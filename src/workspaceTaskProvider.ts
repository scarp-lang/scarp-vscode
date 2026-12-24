/** Native VS Code Task Provider for an explicit, trusted Scarp project. */
import * as vscode from 'vscode';
import { executeProcess } from './cli';
import { resolveConfiguredCompiler } from './compilerDiscovery';
import { hasProjectWorkflow } from './projectWorkflow';
import { sameProjectDisk, snapshotProjectDisk } from './projectDiskSnapshot';
import { humanTestText } from './testExplorerProtocol';
import { presentWorkspaceTask } from './workspaceTaskPresentation';
import {
  hasDirtyTestDocuments, scanScarpTestProjects, testProjectAllowed, type TestWorkspaceProject
} from './testExplorerWorkspace';
import {
  SCARP_TASK_RECIPES, boundedTaskTimeout, recipeFor, taskArguments, taskDefinition, taskExitStatus, taskLabel,
  type ScarpTaskChoice,
} from './workspaceTaskRecipes';

const TASK_TYPE = 'scarp-workspace';
const LINE = '\r\n';
const CONFIRM = 'Run Scarp tests';
const MAX_SUGGESTED_TASK_PROJECTS = 12;

interface TaskOwner {
  busy(): boolean;
  hold(): (() => void) | undefined;
}

function toTerminal(text: string): string {
  return text.replace(/\r?\n/g, LINE);
}

function failureMessage(error: unknown): string {
  return humanTestText(error instanceof Error ? error.message : String(error), 1200) ??
    'This Scarp task could not complete.';
}

function isFolder(value: vscode.TaskScope | vscode.WorkspaceFolder | undefined): value is vscode.WorkspaceFolder {
  return value !== undefined && typeof value === 'object' && value.uri.scheme === 'file';
}

function sameFolder(first: vscode.WorkspaceFolder, second: vscode.WorkspaceFolder): boolean {
  return first.uri.toString() === second.uri.toString();
}

function projectTimeout(project: TestWorkspaceProject, programs: boolean): number {
  const value = vscode.workspace.getConfiguration('scarp', project.rootUri).get<number>('checkTimeoutMs');
  return boundedTaskTimeout(value, programs);
}

function trustedSettings(project: TestWorkspaceProject): { readonly command: string; readonly discovery: boolean } {
  const scoped = vscode.workspace.getConfiguration('scarp', project.rootUri);
  return {
    command: scoped.get<string>('compilerPath', 'scarp').trim(),
    discovery: scoped.get<boolean>('autoDiscoverCompiler', true),
  };
}

class ScarpTaskTerminal implements vscode.Pseudoterminal, vscode.Disposable {
  private readonly writer = new vscode.EventEmitter<string>();
  private readonly closeSignal = new vscode.EventEmitter<number>();
  private readonly aborter = new AbortController();
  private opened = false;
  private completed = false;
  private closedByHost = false;

  readonly onDidWrite = this.writer.event;
  readonly onDidClose = this.closeSignal.event;

  constructor(
    private readonly project: TestWorkspaceProject,
    private readonly choice: ScarpTaskChoice,
    private readonly owner: TaskOwner,
  ) {}

  open(): void {
    if (this.opened || this.closedByHost) { return; }
    this.opened = true;
    void this.execute();
  }

  close(): void {
    if (this.closedByHost) { return; }
    this.closedByHost = true;
    this.aborter.abort();
    this.writer.dispose();
    this.closeSignal.dispose();
  }

  dispose(): void { this.close(); }

  handleInput(data: string): void {
    if (data.includes('\u0003') && !this.completed) {
      this.aborter.abort();
      this.line('Cancelling the Scarp compiler operation…');
    }
  }

  private line(value: string): void {
    if (!this.closedByHost) { this.writer.fire(toTerminal(value) + LINE); }
  }

  private finish(code: number): void {
    if (this.completed || this.closedByHost) { return; }
    this.completed = true;
    this.closeSignal.fire(code);
  }

  private canStart(): boolean {
    return !this.closedByHost && !this.aborter.signal.aborted && testProjectAllowed(this.project);
  }

  private async execute(): Promise<void> {
    const recipe = recipeFor(this.choice.action);
    let release: (() => void) | undefined;
    let lastExit = 1;
    try {
      if (!this.canStart()) {
        this.line('Trust and open this local Scarp workspace before using its tasks.');
        return;
      }
      this.line('Scarp · ' + recipe.caption + ' · ' + (humanTestText(this.project.label, 100) ?? 'project'));
      this.line(recipe.intent);
      if (this.owner.busy()) {
        this.line('Another Scarp workspace task or Testing run is active.');
        return;
      }
      if (recipe.runsPrograms) {
        // Task definitions can be request sources other than the palette.
        // Never let a checked-in automatic run option execute Scarp tests.
        const decision = await vscode.window.showWarningMessage(
          'Run all saved tests in ' + this.project.label + '?',
          { modal: true, detail: 'This runs the configured Scarp compiler and the current trusted project tests.' },
          CONFIRM,
        );
        if (decision !== CONFIRM || !this.canStart()) {
          this.line('Scarp test execution was not approved.');
          lastExit = 0;
          return;
        }
      }
      release = this.owner.hold();
      if (!release) {
        this.line('Another Scarp workspace task or Testing run acquired the lane first.');
        return;
      }
      if (!this.canStart()) { throw new Error('Scarp project eligibility changed before execution.'); }
      if (hasDirtyTestDocuments(this.project)) {
        throw new Error('Save the Scarp source and input fixtures before running this task.');
      }
      const settings = trustedSettings(this.project);
      const before = await snapshotProjectDisk(this.project.root, true, this.choice.action !== 'verify');
      if (!this.canStart() || hasDirtyTestDocuments(this.project)) {
        throw new Error('Scarp inputs changed while preparing this task.');
      }
      const compiler = await resolveConfiguredCompiler(settings.command, settings.discovery, this.aborter.signal);
      const capability = await executeProcess(compiler.binary, ['diagnose', '--json'], {
        timeoutMs: 5000, maxOutputBytes: 65536, signal: this.aborter.signal,
      });
      if (capability.exitCode !== 0 || !hasProjectWorkflow(capability.stdout)) {
        throw new Error('The configured Scarp compiler does not support this project task.');
      }
      const selectedNow = trustedSettings(this.project);
      if (!this.canStart() || selectedNow.command !== settings.command ||
          selectedNow.discovery !== settings.discovery || hasDirtyTestDocuments(this.project)) {
        throw new Error('Scarp compiler settings or project input changed before the task started.');
      }
      const prepared = await snapshotProjectDisk(this.project.root, true, this.choice.action !== 'verify');
      if (!sameProjectDisk(before, prepared) || !this.canStart()) {
        throw new Error('Scarp project inputs changed while resolving the compiler.');
      }
      this.line('Compiler: Scarp ' + compiler.version);
      const outcome = await executeProcess(compiler.binary, taskArguments(this.choice, this.project.root), {
        cwd: this.project.root,
        timeoutMs: projectTimeout(this.project, recipe.runsPrograms),
        maxOutputBytes: 1024 * 1024,
        signal: this.aborter.signal,
      });
      if (!this.canStart() || hasDirtyTestDocuments(this.project)) {
        throw new Error('Scarp workspace inputs changed while this task was running.');
      }
      const after = await snapshotProjectDisk(this.project.root, true, this.choice.action !== 'verify');
      if (!sameProjectDisk(prepared, after)) {
        throw new Error('Scarp source or test fixtures changed during the task. Repeat to get a current result.');
      }
      const display = presentWorkspaceTask(this.choice, outcome, { windowsPaths: process.platform === 'win32' });
      for (const line of display.lines) { this.line(line); }
      lastExit = taskExitStatus(display.invalidReport && outcome.exitCode === 0 ? 1 : outcome.exitCode,
        this.aborter.signal.aborted);
      this.line('Scarp task exit: ' + lastExit);
    } catch (error) {
      if (!this.closedByHost) { this.line(failureMessage(error)); }
    } finally {
      release?.();
      this.finish(taskExitStatus(lastExit, this.aborter.signal.aborted));
    }
  }
}

export class ScarpWorkspaceTaskProvider implements vscode.TaskProvider, vscode.Disposable {
  private readonly subscription: vscode.Disposable;
  private catalog = new Map<string, TestWorkspaceProject>();
  private disposed = false;
  private active = false;
  private serial = 0;
  private readonly subscriptions: vscode.Disposable[] = [];

  constructor(private readonly workbenchBusy: () => boolean) {
    this.subscription = vscode.tasks.registerTaskProvider(TASK_TYPE, this);
    this.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(() => this.invalidate()));
    this.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => this.invalidate()));
    this.subscriptions.push(vscode.commands.registerCommand('scarp.openWorkspaceTasks', () => this.pickTask()));
  }

  private invalidate(): void {
    this.serial += 1;
    this.catalog.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.invalidate();
    for (const item of this.subscriptions.splice(0)) { item.dispose(); }
    this.subscription.dispose();
  }

  engaged(): boolean { return this.active; }

  private busy(): boolean { return this.disposed || this.active || this.workbenchBusy(); }

  private hold(): (() => void) | undefined {
    if (this.busy()) { return undefined; }
    this.active = true;
    let once = false;
    return () => {
      if (!once) { once = true; this.active = false; }
    };
  }

  private key(folder: vscode.WorkspaceFolder, relative: string): string {
    return folder.uri.toString() + '\0' + relative;
  }

  private async inventory(): Promise<readonly TestWorkspaceProject[]> {
    if (this.disposed || !vscode.workspace.isTrusted) { return []; }
    const initial = this.serial;
    const cts = new vscode.CancellationTokenSource();
    try {
      const current = await scanScarpTestProjects(cts.token);
      if (this.disposed || initial !== this.serial || !vscode.workspace.isTrusted) { return []; }
      this.catalog = new Map(current.offered.map(project => [this.key(project.workspace, project.shortPath), project]));
      return current.offered;
    } finally {
      cts.dispose();
    }
  }

  private example(project: TestWorkspaceProject, choice: ScarpTaskChoice): vscode.Task {
    const definition = { ...choice };
    const action = recipeFor(choice.action);
    const task = new vscode.Task(
      definition,
      project.workspace,
      taskLabel(choice, project.label),
      'Scarp',
      new vscode.CustomExecution(async () => new ScarpTaskTerminal(project, choice, {
        busy: () => this.busy(),
        hold: () => this.hold(),
      })),
      [],
    );
    task.detail = action.intent;
    task.group = choice.action === 'test' ? vscode.TaskGroup.Test :
      choice.action === 'verify' ? vscode.TaskGroup.Build : undefined;
    task.presentationOptions.reveal = vscode.TaskRevealKind.Always;
    task.presentationOptions.panel = vscode.TaskPanelKind.Dedicated;
    return task;
  }

  private async pickTask(): Promise<void> {
    if (!vscode.workspace.isTrusted || this.disposed) {
      void vscode.window.showInformationMessage('Trust the local workspace before selecting a Scarp task.');
      return;
    }
    const available = await this.provideTasks();
    if (!available.length) {
      void vscode.window.showInformationMessage('No Scarp project task recipes were found in the trusted workspace.');
      return;
    }
    const selected = await vscode.window.showQuickPick(
      available.map(task => ({ label: task.name, detail: task.detail, task })),
      { title: 'Scarp workspace tasks', placeHolder: 'Choose Verify, List Tests, or Run Tests', matchOnDetail: true }
    );
    if (!selected || !vscode.workspace.isTrusted || this.disposed) { return; }
    await vscode.tasks.executeTask(selected.task);
  }

  async provideTasks(): Promise<vscode.Task[]> {
    const projects = await this.inventory();
    return projects.slice(0, MAX_SUGGESTED_TASK_PROJECTS).flatMap(project =>
      SCARP_TASK_RECIPES.flatMap(recipe => {
        const choice = taskDefinition({
          type: TASK_TYPE, action: recipe.action, project: project.shortPath,
        }, process.platform === 'win32');
        return choice ? [this.example(project, choice)] : [];
      }));
  }

  async resolveTask(request: vscode.Task): Promise<vscode.Task | undefined> {
    if (this.disposed || !vscode.workspace.isTrusted || !isFolder(request.scope)) { return undefined; }
    const choice = taskDefinition(request.definition, process.platform === 'win32');
    if (!choice) { return undefined; }
    const current = request.scope;
    if (!vscode.workspace.workspaceFolders?.some(folder => sameFolder(current, folder))) { return undefined; }
    await this.inventory();
    const project = this.catalog.get(this.key(current, choice.project));
    if (!project || !testProjectAllowed(project)) { return undefined; }
    const resolved = this.example(project, choice);
    // Preserve the exact normalized sanctioned fields; user-supplied
    // shell/command/args/env keys were refused by taskDefinition.
    resolved.definition = request.definition;
    return resolved;
  }
}
