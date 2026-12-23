/**
 * Native VS Code Testing adapter. Root resolution only scans workspace
 * manifests; the Scarp process starts when a project is expanded or upon
 * explicit Refresh/Run, and only for trusted workspace roots.
 */
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  ScarpTestCoordinator, TestOperationError, type DiscoveryResult, type ProjectCompletion,
  type ProjectTestPorts
} from './testExplorerCoordinator';
import { humanTestText, type ExecutedCase } from './testExplorerProtocol';
import type { TestPlan, TestSelection } from './testExplorerSelection';
import type { ProjectDiskSnapshot } from './projectDiskSnapshot';
import type { WorkspaceTestRow } from './testExplorerReport';
import {
  asPathKey, hasDirtyTestDocuments, projectFileUri, projectTestingInput, scanScarpTestProjects,
  testDiagnosticLocation, testProjectAllowed, type TestWorkspaceProject
} from './testExplorerWorkspace';
import { projectManifestGlob } from './projectManifest';

interface ProjectViewState {
  readonly project: TestWorkspaceProject;
  readonly root: vscode.TestItem;
  readonly testsById: Map<string, string>;
  readonly byPath: Map<string, vscode.TestItem>;
  latest?: DiscoveryResult;
  revision: number;
}

interface ChosenProject {
  readonly state: ProjectViewState;
  all: boolean;
  excludeAll: boolean;
  readonly include: Set<string>;
  readonly exclude: Set<string>;
}

interface ItemSelection {
  readonly state: ProjectViewState;
  readonly test?: string;
}

const RUN_PROJECT_LIMIT = 12;
const neverCancelledToken: vscode.CancellationToken = {
  isCancellationRequested: false,
  onCancellationRequested: () => new vscode.Disposable(() => undefined),
};

export interface TestExplorerOptions {
  makePorts(project: (id: string) => TestWorkspaceProject | undefined): ProjectTestPorts;
  externalTaskBusy?(): boolean;
  report?(result: ProjectCompletion, row: TestWorkspaceProject, snapshot: ProjectDiskSnapshot | undefined): void;
}

function controllerItemId(root: string, relative: string): string {
  return root + ':test:' + encodeURIComponent(relative);
}

function operationMessage(error: unknown): string {
  return humanTestText(error instanceof Error ? error.message : String(error), 240) ??
    'Scarp Testing could not finish this operation.';
}

function isCancelled(error: unknown, token?: vscode.CancellationToken): boolean {
  return token?.isCancellationRequested ||
    (error instanceof TestOperationError && error.reason === 'cancelled') ||
    /\bcancell?ed\b/i.test(operationMessage(error));
}

function cancellationFor(token: vscode.CancellationToken): {
  readonly signal: AbortSignal;
  dispose(): void;
} {
  const controller = new AbortController();
  const subscription = token.onCancellationRequested(() => controller.abort());
  if (token.isCancellationRequested) { controller.abort(); }
  return { signal: controller.signal, dispose: () => subscription.dispose() };
}

function textFailure(result: ExecutedCase): string {
  const context = result.failure;
  if (!context) { return 'Scarp reported a failed test.'; }
  const prefix = [context.phase, context.code].filter(Boolean).join(' · ');
  const message = (prefix ? prefix + ': ' : '') + context.message;
  return context.help ? message + '\n\n' + context.help : message;
}

export class NativeScarpTesting implements vscode.Disposable {
  private readonly controller: vscode.TestController;
  private readonly projects = new Map<string, ProjectViewState>();
  private readonly rows = new Map<string, ItemSelection>();
  private readonly coordinator: ScarpTestCoordinator;
  private readonly resources: vscode.Disposable[] = [];
  private scanGeneration = 0;
  private disposed = false;
  private queueScan?: Promise<void>;
  private activeNativeRun = false;
  private catalogCapped = false;

  constructor(private readonly options: TestExplorerOptions) {
    this.controller = vscode.tests.createTestController('scarp.projectTests', 'Scarp Project Tests');
    this.coordinator = new ScarpTestCoordinator(options.makePorts(id => this.projects.get(id)?.project));
    this.controller.resolveHandler = node => node ? this.discoverNode(node) : this.scan();
    this.controller.refreshHandler = token => this.refresh(token);
    this.resources.push(
      this.controller.createRunProfile('Run Scarp Tests', vscode.TestRunProfileKind.Run,
        (request, token) => this.execute(request, token), true),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.coordinator.invalidate();
        this.markAllStale('Workspace folders changed. Refresh Scarp Testing.');
        void this.scan().catch(() => undefined);
      }),
      vscode.workspace.onDidGrantWorkspaceTrust(() => {
        void this.scan().catch(() => undefined);
      }),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('scarp.compilerPath') ||
            event.affectsConfiguration('scarp.autoDiscoverCompiler') ||
            event.affectsConfiguration('scarp.checkTimeoutMs')) {
          this.coordinator.invalidate();
          this.markAllStale('Scarp compiler or run configuration changed. Refresh before running.');
        }
      }),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (event.contentChanges.length && event.document.uri.scheme === 'file') {
          this.inputChanged(event.document.uri);
        }
      }),
      vscode.workspace.onDidSaveTextDocument(document => this.inputChanged(document.uri)),
    );
    this.watch('**/' + projectManifestGlob, true);
    this.watch('**/*.{srp,stdin,stdout,stderr}', false);
    this.resources.push(
      vscode.commands.registerCommand('scarp.openTestExplorer', () => this.openNativeView()),
      vscode.commands.registerCommand('scarp.refreshTestExplorer', () => this.refresh(neverCancelledToken)),
    );
  }

  dispose(): void {
    this.disposed = true;
    this.scanGeneration += 1;
    this.coordinator.dispose();
    this.projects.clear();
    this.rows.clear();
    for (const resource of this.resources.splice(0)) { resource.dispose(); }
    this.controller.dispose();
  }

  async openNativeView(): Promise<void> {
    await this.scan();
    await vscode.commands.executeCommand('workbench.view.testing.focus');
  }

  currentProjects(): Array<{
    readonly item: TestWorkspaceProject;
    readonly inventory?: DiscoveryResult['inventory'];
  }> {
    if (!vscode.workspace.isTrusted || this.disposed) { return []; }
    return [...this.projects.values()].filter(row => testProjectAllowed(row.project)).map(row => ({
      item: row.project, inventory: row.latest?.inventory,
    }));
  }

  readinessCapped(): boolean { return this.catalogCapped; }

  busy(): boolean {
    return this.activeNativeRun || [...this.projects.values()].some(state => state.root.busy);
  }

  readiness(): WorkspaceTestRow[] {
    if (!vscode.workspace.isTrusted || this.disposed) { return []; }
    return [...this.projects.values()].filter(row => testProjectAllowed(row.project)).map(row => {
      const { project, latest } = row;
      const availability = hasDirtyTestDocuments(project) ? 'unsaved' :
        !latest ? (row.root.error || row.byPath.size ? 'stale' : 'undiscovered') :
          latest.inventory.length ? 'ready' : 'no-tests';
      return { label: project.label, project, availability, snapshot: latest };
    });
  }

  discoveryFor(id: string): DiscoveryResult | undefined {
    const view = this.projects.get(id);
    return view && testProjectAllowed(view.project) ? view.latest : undefined;
  }

  inspectionCurrent(project: TestWorkspaceProject, discovery: DiscoveryResult): boolean {
    const view = this.projects.get(project.id);
    return !!view && view.latest === discovery && this.current(view, view.revision);
  }

  async previewSelection(project: TestWorkspaceProject, paths?: readonly string[]): Promise<TestPlan> {
    const view = this.projects.get(project.id);
    if (!view?.latest || this.options.externalTaskBusy?.() || this.activeNativeRun || view.root.busy) {
      throw new Error('Scarp needs a discovered project and an idle compiler lane to preview a selection.');
    }
    view.root.busy = true;
    try {
      return await this.coordinator.preview(project, { projectId: project.id, include: paths });
    } finally {
      view.root.busy = false;
    }
  }

  async rerun(projectId: string, paths: readonly string[]): Promise<void> {
    const view = this.projects.get(projectId);
    if (!view?.latest || !testProjectAllowed(view.project) || this.disposed ||
        this.activeNativeRun || !paths.length || new Set(paths).size !== paths.length) {
      throw new Error('Refresh Scarp Testing before requesting this rerun.');
    }
    const tests = paths.map(file => view.byPath.get(file));
    if (tests.some(item => item === undefined)) {
      throw new Error('A previously failing test is no longer discovered under the same path.');
    }
    await this.execute(new vscode.TestRunRequest(tests as vscode.TestItem[]), neverCancelledToken);
  }

  private watch(glob: string, manifest: boolean): void {
    const watcher = vscode.workspace.createFileSystemWatcher(glob);
    const changed = (uri: vscode.Uri, rescan: boolean): void => {
      this.inputChanged(uri);
      if (manifest && rescan && this.projects.size) {
        // Reconcile roots on manifest creation/deletion but never discover or
        // execute tests in response to an ambient filesystem notification.
        void this.scan().catch(() => undefined);
      }
    };
    this.resources.push(
      watcher,
      watcher.onDidCreate(uri => changed(uri, true)),
      watcher.onDidChange(uri => changed(uri, false)),
      watcher.onDidDelete(uri => changed(uri, true)),
    );
  }

  private inputChanged(uri: vscode.Uri): void {
    if (uri.scheme !== 'file') { return; }
    for (const state of this.projects.values()) {
      if (!projectTestingInput(state.project.root, uri.fsPath)) { continue; }
      this.coordinator.invalidate(state.project.id);
      state.revision += 1;
      state.latest = undefined;
      state.root.error = 'Scarp project input changed. Refresh this test project.';
    }
  }

  private markAllStale(message: string): void {
    for (const item of this.projects.values()) {
      item.revision += 1;
      item.latest = undefined;
      item.root.error = message;
    }
  }

  private async scan(token: vscode.CancellationToken = neverCancelledToken): Promise<void> {
    if (this.disposed) { return; }
    if (this.queueScan) {
      // If a topology change arrived while globbing, invalidate that result
      // and do one fresh pass; no recursive compiler discovery is triggered.
      this.scanGeneration += 1;
      await this.queueScan.catch(() => undefined);
      if (this.disposed || token.isCancellationRequested) { return; }
      if (this.queueScan) { await this.queueScan; return; }
    }
    const generation = ++this.scanGeneration;
    const linked = cancellationFor(token);
    const operation = scanScarpTestProjects(token, linked.signal).then(result => {
      if (this.disposed || generation !== this.scanGeneration || linked.signal.aborted) { return; }
      this.catalogCapped = result.capped;
      this.applyCatalog(result.offered);
      if (result.capped) {
        const first = this.projects.values().next().value as ProjectViewState | undefined;
        if (first && !first.root.error) {
          first.root.error = 'Scarp Testing only expands a bounded set of workspace projects.';
        }
      }
    }).finally(() => {
      linked.dispose();
      if (this.queueScan === operation) { this.queueScan = undefined; }
    });
    this.queueScan = operation;
    return operation;
  }

  private applyCatalog(catalog: readonly TestWorkspaceProject[]): void {
    const live = new Set(catalog.map(item => item.id));
    for (const [id, existing] of this.projects) {
      if (!live.has(id)) { this.remove(existing); }
    }
    const ordered: vscode.TestItem[] = [];
    for (const project of catalog) {
      let view = this.projects.get(project.id);
      if (view && asPathKey(view.project.manifest) !== asPathKey(project.manifest)) {
        this.remove(view);
        view = undefined;
      }
      if (!view) {
        const root = this.controller.createTestItem(project.id, project.label, vscode.Uri.file(project.manifest));
        root.canResolveChildren = true;
        root.description = project.shortPath === '.' ? 'Scarp workspace project' : project.shortPath;
        view = {
          project,
          root,
          testsById: new Map(),
          byPath: new Map(),
          revision: 0,
        };
        this.projects.set(project.id, view);
        this.rows.set(root.id, { state: view });
      }
      ordered.push(view.root);
    }
    this.controller.items.replace(ordered);
  }

  private remove(state: ProjectViewState): void {
    this.coordinator.remove(state.project.id);
    for (const id of state.testsById.keys()) { this.rows.delete(id); }
    this.projects.delete(state.project.id);
    this.rows.delete(state.root.id);
    this.controller.items.delete(state.root.id);
  }

  private async refresh(token: vscode.CancellationToken): Promise<void> {
    await this.scan(token);
    for (const state of this.projects.values()) {
      if (token.isCancellationRequested || this.disposed) { return; }
      // Unopened project roots stay lazy; refresh recognized roots and stale
      // roots with previous materialized test files only.
      if (state.latest || state.byPath.size) {
        await this.discoverNode(state.root, token);
      }
    }
  }

  private async discoverNode(
    node: vscode.TestItem, token: vscode.CancellationToken = neverCancelledToken
  ): Promise<void> {
    const selection = this.rows.get(node.id);
    if (!selection || selection.test || this.disposed || node.busy) { return; }
    const state = selection.state;
    if (this.options.externalTaskBusy?.()) {
      node.error = 'A Scarp workspace task is active. Refresh after it finishes.';
      return;
    }
    if (!testProjectAllowed(state.project)) {
      node.error = 'Trust this workspace to inspect Scarp test files.';
      return;
    }
    const current = state.revision;
    const linked = cancellationFor(token);
    node.busy = true;
    try {
      const found = await this.coordinator.discover(state.project, linked.signal);
      if (!this.current(state, current) || linked.signal.aborted) { return; }
      await this.applyDiscovery(state, found, current);
    } catch (error) {
      if (!isCancelled(error, token) && this.current(state, current)) {
        state.latest = undefined;
        node.error = operationMessage(error);
      }
    } finally {
      linked.dispose();
      node.busy = false;
    }
  }

  private current(state: ProjectViewState, generation: number): boolean {
    return !this.disposed && this.projects.get(state.project.id) === state &&
      state.revision === generation && testProjectAllowed(state.project);
  }

  private async applyDiscovery(state: ProjectViewState, output: DiscoveryResult, revision: number): Promise<void> {
    const items: vscode.TestItem[] = [];
    const labels: Array<{ readonly path: string; readonly id: string; readonly item: vscode.TestItem }> = [];
    for (const test of output.inventory) {
      const uri = await projectFileUri(state.project, test.path);
      if (!uri || !this.current(state, revision)) {
        throw new Error('A listed Scarp test file changed or cannot be opened locally.');
      }
      const id = controllerItemId(state.project.id, test.path);
      const item = this.controller.createTestItem(id, test.basename, uri);
      item.description = test.path;
      items.push(item);
      labels.push({ path: test.path, id, item });
    }
    if (!this.current(state, revision)) { return; }
    for (const id of state.testsById.keys()) { this.rows.delete(id); }
    state.testsById.clear();
    state.byPath.clear();
    for (const row of labels) {
      state.testsById.set(row.id, row.path);
      state.byPath.set(row.path, row.item);
      this.rows.set(row.id, { state, test: row.path });
    }
    state.latest = output;
    state.root.children.replace(items);
    state.root.error = undefined;
    state.root.description = items.length ? items.length + ' Scarp tests' : 'No tests under tests/*.srp';
  }

  private selectionFor(request: vscode.TestRunRequest): ChosenProject[] {
    const values = new Map<string, ChosenProject>();
    const choose = (item: vscode.TestItem, exclusion: boolean): void => {
      const location = this.rows.get(item.id);
      if (!location || !this.projects.has(location.state.project.id)) { return; }
      const id = location.state.project.id;
      let selection = values.get(id);
      if (!selection) {
        if (exclusion) { return; }
        selection = { state: location.state, all: false, excludeAll: false, include: new Set(), exclude: new Set() };
        values.set(id, selection);
      }
      if (exclusion) {
        if (location.test === undefined) { selection.excludeAll = true; }
        else { selection.exclude.add(location.test); }
      } else if (location.test === undefined) {
        selection.all = true;
      } else {
        selection.include.add(location.test);
      }
    };
    if (request.include !== undefined) {
      request.include.forEach(item => choose(item, false));
    } else {
      for (const state of this.projects.values()) { choose(state.root, false); }
    }
    request.exclude?.forEach(item => choose(item, true));
    return [...values.values()].filter(value => !value.excludeAll);
  }

  private async execute(request: vscode.TestRunRequest, token: vscode.CancellationToken): Promise<void> {
    if (this.disposed || token.isCancellationRequested) { return; }
    const running = this.controller.createTestRun(request, 'Scarp project tests', false);
    if (this.activeNativeRun || this.options.externalTaskBusy?.()) {
      running.appendOutput('A Scarp Testing run is already active. Cancel it or wait for it to finish.\r\n');
      running.end();
      return;
    }
    this.activeNativeRun = true;
    try {
      if (!vscode.workspace.isTrusted) {
        running.appendOutput('Trust the workspace before running Scarp tests.\r\n');
        return;
      }
      if (!this.projects.size) { await this.scan(token); }
      const projects = this.selectionFor(request);
      if (!projects.length) {
        running.appendOutput('No trusted local Scarp tests match this request. Refresh Testing.\r\n');
        return;
      }
      if (projects.length > RUN_PROJECT_LIMIT) {
        running.appendOutput('Choose twelve or fewer Scarp test projects per run.\r\n');
        return;
      }
      for (const selection of projects) {
        if (token.isCancellationRequested || this.disposed) { break; }
        await this.executeProject(running, selection, token);
      }
    } catch (error) {
      if (!isCancelled(error, token)) { running.appendOutput(operationMessage(error) + '\r\n'); }
    } finally {
      this.activeNativeRun = false;
      running.end();
    }
  }

  private async executeProject(
    native: vscode.TestRun, selection: ChosenProject, token: vscode.CancellationToken
  ): Promise<void> {
    const state = selection.state;
    if (!state.latest && selection.all) { await this.discoverNode(state.root, token); }
    if (hasDirtyTestDocuments(state.project)) {
      native.errored(state.root, new vscode.TestMessage('Save Scarp project test sources and fixtures first.'));
      return;
    }
    if (!state.latest) {
      if (token.isCancellationRequested) { native.skipped(state.root); }
      else { native.errored(state.root, new vscode.TestMessage('Refresh this Scarp project before running tests.')); }
      return;
    }
    if (selection.all && !state.latest.inventory.length) {
      native.skipped(state.root);
      return;
    }
    const request: TestSelection = {
      projectId: state.project.id,
      include: selection.all ? undefined : [...selection.include],
      exclude: [...selection.exclude],
    };
    const attached = cancellationFor(token);
    const pending = new Set<vscode.TestItem>();
    const revision = state.revision;
    try {
      const completed = await this.coordinator.run(state.project, request, attached.signal, {
        planned: plan => {
          for (const test of plan.selected) {
            const item = state.byPath.get(test.path);
            if (item) { pending.add(item); native.enqueued(item); }
          }
        },
        started: selected => {
          for (const path of selected) {
            const item = state.byPath.get(path);
            if (item) { native.started(item); }
          }
        },
      });
      if (!this.current(state, revision) || attached.signal.aborted) {
        for (const item of pending) { native.skipped(item); }
        return;
      }
      try {
        this.options.report?.(completed, state.project, state.latest?.snapshot);
      } catch {
        native.appendOutput('Scarp results are available; the optional local history could not be updated.\r\n');
      }
      native.appendOutput(state.project.label + ': ' + completed.outcomes.length +
        ' executed in ' + completed.durationMs + ' ms.\r\n');
      for (const result of completed.outcomes) {
        const item = state.byPath.get(result.path);
        if (!item) { continue; }
        if (result.outcome === 'failed') {
          const detail = new vscode.TestMessage(textFailure(result));
          const location = result.failure?.at;
          if (location) {
            detail.location = await testDiagnosticLocation(
              state.project, location.path, location.start, location.end
            );
          }
          if (!this.current(state, revision) || attached.signal.aborted) { break; }
          native.failed(item, detail);
        } else {
          native.passed(item);
        }
        pending.delete(item);
      }
      for (const item of pending) { native.skipped(item); }
    } catch (error) {
      if (error instanceof TestOperationError && error.reason === 'empty') { return; }
      const cancelled = isCancelled(error, token);
      if (!pending.size && !cancelled) {
        native.errored(state.root, new vscode.TestMessage(operationMessage(error)));
      }
      for (const item of pending) {
        if (cancelled) { native.skipped(item); }
        else { native.errored(item, new vscode.TestMessage(operationMessage(error))); }
      }
    } finally {
      attached.dispose();
    }
  }
}
