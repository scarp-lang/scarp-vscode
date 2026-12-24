/**
 * Testing view operation boundary. Compiler commands are injected so the host
 * can enforce workspace trust, use its existing executable resolution, and
 * avoid spinning up a compiler at activation. There is one active lane.
 */
import type { ProcessResult } from './cli';
import { projectTestListArgv } from './projectWorkflow';
import { sameProjectDisk, type ProjectDiskSnapshot } from './projectDiskSnapshot';
import {
  advertisedTestProtocol, discoveryReport, executionReport, testExecutionArgv,
  type ExecutedCase, type ListedCase, type ReportPolicy, type ScarpTestCapabilities
} from './testExplorerProtocol';
import {
  confirmTestListing, planTestSelection, testResultCoverage,
  type TestPlan, type TestSelection
} from './testExplorerSelection';

export interface TestProjectIdentity {
  readonly id: string;
  readonly root: string;
  readonly label: string;
}

export interface ReadyCompiler {
  readonly binary: string;
  readonly version: string;
  /**
   * Read-only commands may discover a compiler. Executions must retain the
   * resolving option/identity, never fall back after a selection was shown.
   */
  readonly epoch: number;
}

export interface ProjectTestPorts {
  readonly windowsPaths: boolean;
  eligible(project: TestProjectIdentity): boolean;
  dirty(project: TestProjectIdentity): boolean;
  compiler(project: TestProjectIdentity, signal: AbortSignal): Promise<ReadyCompiler>;
  snapshot(project: TestProjectIdentity, signal: AbortSignal): Promise<ProjectDiskSnapshot>;
  process(
    binary: string, args: readonly string[], request: {
      readonly signal: AbortSignal;
      readonly purpose: 'help' | 'list' | 'run';
      readonly project: TestProjectIdentity;
    }
  ): Promise<ProcessResult>;
  log?(project: TestProjectIdentity, reason: string): void;
}

export interface DiscoveryResult {
  readonly project: TestProjectIdentity;
  readonly compiler: ReadyCompiler;
  readonly protocols: ScarpTestCapabilities;
  readonly snapshot: ProjectDiskSnapshot;
  readonly inventory: readonly ListedCase[];
  readonly at: number;
}

export interface ProjectCompletion {
  readonly project: TestProjectIdentity;
  readonly compiler: string;
  readonly plan: TestPlan;
  readonly outcomes: readonly ExecutedCase[];
  readonly durationMs: number;
  readonly startedAt: number;
  readonly coverage: ReturnType<typeof testResultCoverage>;
}

export interface ProjectRunObserver {
  planned?(plan: TestPlan): void;
  started?(paths: readonly string[]): void;
}

export class TestOperationError extends Error {
  constructor(
    readonly reason: 'cancelled' | 'disposed' | 'trust' | 'dirty' | 'changed' | 'unsupported' |
      'stale-inventory' | 'busy' | 'process' | 'empty',
    message: string
  ) {
    super(message);
    this.name = 'TestOperationError';
  }
}

function operationError(reason: TestOperationError['reason'], message: string): never {
  throw new TestOperationError(reason, message);
}

interface LaneRequest {
  readonly id: string;
  readonly controller: AbortController;
  readonly teardown: () => void;
  readonly active: () => Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (failure: unknown) => void;
}

const MAX_QUEUED_OPERATIONS = 16;

class ProjectTestLane {
  private active?: LaneRequest;
  private readonly waiting: LaneRequest[] = [];
  private disposed = false;

  run<T>(id: string, parent: AbortSignal | undefined, perform: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new TestOperationError('disposed', 'Scarp Testing is no longer available.'));
    }
    if (parent?.aborted) {
      return Promise.reject(new TestOperationError('cancelled', 'Scarp testing was cancelled.'));
    }
    if (this.waiting.length >= MAX_QUEUED_OPERATIONS) {
      return Promise.reject(new TestOperationError('busy', 'Too many Scarp testing operations are queued.'));
    }
    const controller = new AbortController();
    return new Promise<T>((resolve, reject) => {
      const abortParent = (): void => controller.abort();
      const onQueuedAbort = (): void => {
        const index = this.waiting.indexOf(entry);
        if (index < 0) { return; }
        this.waiting.splice(index, 1);
        entry.teardown();
        reject(new TestOperationError('cancelled', 'Queued Scarp testing was cancelled.'));
      };
      const entry: LaneRequest = {
        id,
        controller,
        teardown: () => {
          parent?.removeEventListener('abort', abortParent);
          controller.signal.removeEventListener('abort', onQueuedAbort);
        },
        active: () => perform(controller.signal),
        resolve: value => resolve(value as T),
        reject,
      };
      this.waiting.push(entry);
      parent?.addEventListener('abort', abortParent, { once: true });
      controller.signal.addEventListener('abort', onQueuedAbort, { once: true });
      if (parent?.aborted) { controller.abort(); }
      this.drain();
    });
  }

  private drain(): void {
    if (this.disposed || this.active) { return; }
    const entry = this.waiting.shift();
    if (!entry) { return; }
    this.active = entry;
    void Promise.resolve().then(() => {
      if (entry.controller.signal.aborted) {
        return operationError('cancelled', 'Scarp testing was cancelled before compiler start.');
      }
      return entry.active();
    }).then(entry.resolve, entry.reject).finally(() => {
      entry.teardown();
      if (this.active === entry) { this.active = undefined; }
      this.drain();
    });
  }

  cancel(id?: string): void {
    if (this.active && (id === undefined || this.active.id === id)) {
      this.active.controller.abort();
    }
    // The abort callback synchronously removes a waiting entry.
    for (const item of [...this.waiting]) {
      if (id === undefined || item.id === id) { item.controller.abort(); }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.cancel();
  }
}

interface OperationPin {
  readonly project: TestProjectIdentity;
  readonly signal: AbortSignal;
  readonly localGeneration: number;
  readonly configGeneration: number;
}

function nowMs(start: number): number {
  return Math.max(0, Date.now() - start);
}

function compilerMatches(before: ReadyCompiler, after: ReadyCompiler): boolean {
  return before.binary === after.binary && before.version === after.version && before.epoch === after.epoch;
}

export class ScarpTestCoordinator {
  private readonly lane = new ProjectTestLane();
  private readonly generations = new Map<string, number>();
  private readonly cached = new Map<string, DiscoveryResult>();
  private configGeneration = 0;
  private disposed = false;

  constructor(private readonly ports: ProjectTestPorts) {}

  peek(projectId: string): DiscoveryResult | undefined {
    return this.cached.get(projectId);
  }

  invalidate(projectId?: string): void {
    if (projectId === undefined) {
      this.configGeneration += 1;
      this.cached.clear();
      this.lane.cancel();
      return;
    }
    this.cached.delete(projectId);
    this.generations.set(projectId, (this.generations.get(projectId) ?? 0) + 1);
    this.lane.cancel(projectId);
  }

  remove(projectId: string): void {
    this.invalidate(projectId);
    this.generations.delete(projectId);
  }

  dispose(): void {
    this.disposed = true;
    this.cached.clear();
    this.generations.clear();
    this.lane.dispose();
  }

  private pin(project: TestProjectIdentity, signal: AbortSignal): OperationPin {
    const pin = {
      project,
      signal,
      localGeneration: this.generations.get(project.id) ?? 0,
      configGeneration: this.configGeneration,
    };
    this.guard(pin);
    return pin;
  }

  private guard(pin: OperationPin): void {
    if (this.disposed) { return operationError('disposed', 'Scarp Testing has been closed.'); }
    if (this.configGeneration !== pin.configGeneration ||
        (this.generations.get(pin.project.id) ?? 0) !== pin.localGeneration) {
      return operationError('changed', 'Scarp inputs or settings changed. Refresh Testing and retry.');
    }
    if (pin.signal.aborted) { return operationError('cancelled', 'Scarp testing was cancelled.'); }
    if (!this.ports.eligible(pin.project)) {
      return operationError('trust', 'Testing requires a trusted, local Scarp workspace project.');
    }
    if (this.ports.dirty(pin.project)) {
      return operationError('dirty', 'Save the open Scarp test inputs; Testing does not save them for you.');
    }
  }

  private async snapshot(pin: OperationPin): Promise<ProjectDiskSnapshot> {
    this.guard(pin);
    const result = await this.ports.snapshot(pin.project, pin.signal);
    this.guard(pin);
    return result;
  }

  private async unchanged(pin: OperationPin, previous: ProjectDiskSnapshot): Promise<void> {
    const current = await this.snapshot(pin);
    if (!sameProjectDisk(previous, current)) {
      return operationError('changed', 'A Scarp source, manifest, or test fixture changed on disk. Retry.');
    }
  }

  private async invoke(
    pin: OperationPin, compiler: ReadyCompiler, args: readonly string[], purpose: 'help' | 'list' | 'run'
  ): Promise<ProcessResult> {
    this.guard(pin);
    try {
      const result = await this.ports.process(compiler.binary, args, {
        project: pin.project,
        signal: pin.signal,
        purpose,
      });
      this.guard(pin);
      return result;
    } catch (error) {
      this.guard(pin);
      this.ports.log?.(pin.project, purpose + ' did not complete: ' + String(error));
      throw error;
    }
  }

  private policy(version?: 1 | 2): ReportPolicy {
    return { windowsPaths: this.ports.windowsPaths, expectedVersion: version };
  }

  private async discoverNow(pin: OperationPin): Promise<DiscoveryResult> {
    const before = await this.snapshot(pin);
    const compiler = await this.ports.compiler(pin.project, pin.signal);
    this.guard(pin);
    const help = await this.invoke(pin, compiler, ['guide', 'test'], 'help');
    const protocols = advertisedTestProtocol(help.exitCode === 0 && !help.signal ? help.stdout : '');
    if (!protocols.discovery) {
      return operationError('unsupported', 'This Scarp compiler does not advertise structured test discovery.');
    }
    const proof = await this.invoke(
      pin, compiler, projectTestListArgv(pin.project.root), 'list'
    );
    const inventory = discoveryReport(proof, this.policy(1));
    await this.unchanged(pin, before);
    const result = { project: pin.project, compiler, protocols, snapshot: before, inventory, at: Date.now() };
    this.cached.set(pin.project.id, result);
    return result;
  }

  discover(project: TestProjectIdentity, signal?: AbortSignal): Promise<DiscoveryResult> {
    return this.lane.run(project.id, signal, active => this.discoverNow(this.pin(project, active)));
  }

  private async provePlan(pin: OperationPin, request: TestSelection, observer?: ProjectRunObserver): Promise<{
    readonly supplied: DiscoveryResult;
    readonly compiler: ReadyCompiler;
    readonly plan: TestPlan;
  }> {
    const project = pin.project;
    const supplied = this.cached.get(project.id);
    if (!supplied || supplied.project.root !== project.root || request.projectId !== project.id) {
      return operationError('stale-inventory', 'Refresh this Scarp project in Testing before choosing tests.');
    }
    await this.unchanged(pin, supplied.snapshot);
    const compiler = await this.ports.compiler(project, pin.signal);
    this.guard(pin);
    if (!compilerMatches(supplied.compiler, compiler)) {
      return operationError('changed', 'The configured Scarp compiler changed since discovery.');
    }
    if (!supplied.protocols.execution) {
      return operationError('unsupported', 'This Scarp compiler does not support guarded test execution.');
    }
    const plan = planTestSelection(request, supplied.inventory, this.policy());
    observer?.planned?.(plan);
    if (!plan.steps.length) {
      return operationError('empty', 'This Scarp operation selected no tests.');
    }
    const unfiltered = await this.invoke(pin, compiler, projectTestListArgv(project.root), 'list');
    confirmTestListing(plan.inventory, discoveryReport(unfiltered, this.policy(1)));
    for (const step of plan.steps) {
      if (step.filter !== undefined) {
        const filtered = await this.invoke(
          pin, compiler, projectTestListArgv(project.root, step.filter), 'list'
        );
        confirmTestListing(step.expected, discoveryReport(filtered, this.policy(1)));
      }
    }
    await this.unchanged(pin, supplied.snapshot);
    return { supplied, compiler, plan };
  }

  preview(
    project: TestProjectIdentity, request: TestSelection, signal?: AbortSignal
  ): Promise<TestPlan> {
    return this.lane.run(project.id, signal, async active => {
      const inspected = await this.provePlan(this.pin(project, active), request);
      return inspected.plan;
    });
  }

  run(
    project: TestProjectIdentity,
    request: TestSelection,
    signal?: AbortSignal,
    observer: ProjectRunObserver = {},
  ): Promise<ProjectCompletion> {
    return this.lane.run(project.id, signal, async active => {
      const pin = this.pin(project, active);
      // Prove every filter before executing even one test. A stale selection
      // cannot become a partial surprise run.
      const { supplied, compiler: verifiedCompiler, plan } = await this.provePlan(pin, request, observer);
      const startedAt = Date.now();
      const outcomes: ExecutedCase[] = [];
      const protocol = supplied.protocols.v2 ? 2 : 1;
      for (const step of plan.steps) {
        await this.unchanged(pin, supplied.snapshot);
        observer.started?.(step.expected.map(item => item.path));
        const report = await this.invoke(
          pin,
          verifiedCompiler,
          testExecutionArgv(project.root, protocol, step.filter),
          'run'
        );
        outcomes.push(...executionReport(report, step.expected, this.policy(protocol)));
      }
      await this.unchanged(pin, supplied.snapshot);
      const paths = new Set(outcomes.map(item => item.path));
      const coverage = testResultCoverage(plan.inventory, plan.selected, paths);
      if (coverage.missing.length || paths.size !== outcomes.length) {
        return operationError('process', 'Scarp did not report every verified test outcome exactly once.');
      }
      return {
        project,
        compiler: verifiedCompiler.version,
        plan,
        outcomes,
        startedAt,
        durationMs: nowMs(startedAt),
        coverage,
      };
    });
  }
}
