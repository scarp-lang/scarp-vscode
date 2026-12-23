/**
 * Editor-only workbench for viewing a test run, choosing a comparable history
 * entry, and explicitly using a redacted clipboard export. Stored reports are
 * read-only, capped, local text documents; no webview or HTML is needed.
 */
import * as vscode from 'vscode';
import {
  TEST_HISTORY_KEY, ScarpTestHistory, safeSnapshotFingerprint, type RunNote
} from './testExplorerHistory';
import type { ProjectCompletion } from './testExplorerCoordinator';
import type { ProjectDiskSnapshot } from './projectDiskSnapshot';
import type { TestWorkspaceProject } from './testExplorerWorkspace';
import type { ListedCase } from './testExplorerProtocol';
import {
  comparisonReport, exportRun, retestInstructions, runReport, summarizeRun, workspaceReport,
  type WorkspaceTestRow,
} from './testExplorerReport';

const SCHEME = 'scarp-testing-report';
const OPEN_DOCUMENT_LIMIT = 12;
const MAX_BODY_CHARS = 42_000;
const CANCEL = 'Cancel';
const CLEAR = 'Clear history';

interface CurrentProject {
  readonly item: TestWorkspaceProject;
  readonly inventory?: readonly ListedCase[];
}

export interface TestHistoryActions {
  currentProjects(): readonly CurrentProject[];
  readiness(): readonly WorkspaceTestRow[];
  readinessCapped(): boolean;
  openNativeView(): Promise<void>;
  rerun(projectId: string, paths: readonly string[]): Promise<void>;
}

interface PickAction extends vscode.QuickPickItem {
  readonly action: 'text' | 'compare' | 'rerun' | 'summary' | 'relative' | 'clear';
}

interface PickProject extends vscode.QuickPickItem {
  readonly project: CurrentProject;
}

interface PickRun extends vscode.QuickPickItem {
  readonly note: RunNote;
}

type ReportKind = 'run' | 'comparison' | 'readiness' | 'fixture' | 'plan';

export class LocalReportDocuments implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly documents = new Map<string, string>();
  private sequence = 0;
  private readonly subscription: vscode.Disposable;

  private readonly scheme: string;
  private readonly allowed: ReadonlySet<ReportKind>;

  constructor(kinds: readonly ReportKind[] = ['run', 'comparison', 'readiness']) {
    this.allowed = new Set(kinds);
    this.scheme = this.allowed.has('fixture') ? 'scarp-testing-inspection' : SCHEME;
    this.subscription = vscode.workspace.registerTextDocumentContentProvider(this.scheme, this);
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const category = uri.path.split('/')[1] as ReportKind;
    if (uri.scheme !== this.scheme || !this.allowed.has(category) || uri.authority || uri.query || uri.fragment ||
        !/^\/[a-z0-9-]+\/\d+\.txt$/u.test(uri.path)) {
      return 'Invalid Scarp Testing report.\n';
    }
    return this.documents.get(uri.toString()) ??
      'This temporary Scarp Testing report has expired. Reopen it from the command palette.\n';
  }

  async show(kind: ReportKind, report: string): Promise<void> {
    if (!vscode.workspace.isTrusted || !this.allowed.has(kind)) { return; }
    while (this.documents.size >= OPEN_DOCUMENT_LIMIT) {
      const oldest = this.documents.keys().next().value;
      if (oldest === undefined) { break; }
      this.documents.delete(oldest);
    }
    const uri = vscode.Uri.from({ scheme: this.scheme, path: '/' + kind + '/' + (++this.sequence) + '.txt' });
    this.documents.set(uri.toString(), report.slice(0, MAX_BODY_CHARS));
    try {
      const document = await vscode.workspace.openTextDocument(uri);
      if (vscode.workspace.isTrusted) {
        await vscode.window.showTextDocument(document, { preview: true, preserveFocus: false });
      }
    } catch (error) {
      this.documents.delete(uri.toString());
      throw error;
    }
  }

  dispose(): void {
    this.subscription.dispose();
    this.documents.clear();
  }
}

function localTime(epoch: number): string {
  const date = new Date(epoch);
  return Number.isNaN(date.getTime()) ? 'Unknown time' : date.toLocaleString();
}

function describeRun(note: RunNote): PickRun {
  const count = summarizeRun(note);
  return {
    label: localTime(note.startedAt),
    description: count.passed + ' passed / ' + count.failed + ' failed',
    detail: note.compiler + ' · ' + (note.mode === 'project' ? 'whole project' : 'selected tests') +
      (count.notRun ? ' · ' + count.notRun + ' not run' : ''),
    note,
  };
}

class ScarpHistoryAttachedHost implements vscode.Disposable {
  private readonly resources: vscode.Disposable[] = [];
  private readonly reportDocs = new LocalReportDocuments();
  private readonly history: ScarpTestHistory;
  private destroyed = false;

  constructor(
    context: vscode.ExtensionContext,
    private readonly actions: TestHistoryActions,
    public readonly output: vscode.OutputChannel,
  ) {
    this.history = new ScarpTestHistory({
      get: key => context.workspaceState.get(key),
      set: async (key, value) => { await context.workspaceState.update(key, value); },
    }, { windowsPaths: process.platform === 'win32' }, Date.now, () => {
      this.output.appendLine('Scarp Testing could not update its opt-in local test history.');
    });
    this.refreshPreference();
    this.resources.push(
      this.reportDocs,
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('scarp.testing.persistHistory')) { this.refreshPreference(); }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.refreshPreference()),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.refreshPreference()),
      vscode.commands.registerCommand('scarp.showTestRunReport', () => this.runHistory()),
      vscode.commands.registerCommand('scarp.clearTestRunHistory', () => this.clearHistory()),
      vscode.commands.registerCommand('scarp.inspectTestReadiness', () => this.readiness()),
    );
  }

  private refreshPreference(): void {
    // Deliberately read the user/global setting, not an untrusted workspace
    // override. A checked-in settings file cannot opt someone into history.
    const settings = vscode.workspace.getConfiguration('scarp');
    const optIn = settings.inspect<boolean>('testing.persistHistory')?.globalValue === true;
    this.history.configure(vscode.workspace.isTrusted && optIn);
  }

  remember(result: ProjectCompletion, snapshot?: ProjectDiskSnapshot): void {
    if (this.destroyed || !vscode.workspace.isTrusted) { return; }
    const fingerprint = snapshot ? safeSnapshotFingerprint(snapshot) : undefined;
    this.history.remember(result, fingerprint);
  }

  dispose(): void {
    this.destroyed = true;
    for (const resource of this.resources.splice(0)) { resource.dispose(); }
  }

  private trusted(): boolean {
    if (this.destroyed) { return false; }
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showInformationMessage('Trust the local workspace to inspect Scarp Testing.');
      return false;
    }
    return true;
  }

  private async chooseProject(requireHistory: boolean): Promise<CurrentProject | undefined> {
    const choices = this.actions.currentProjects().flatMap(item => {
      const count = this.history.list(item.item.id).length;
      if (requireHistory && count === 0) { return []; }
      return [{ label: item.item.label, description: count ? count + ' recorded runs' : 'No recorded runs',
        detail: item.item.shortPath, project: item } satisfies PickProject];
    });
    if (choices.length === 1) { return choices[0].project; }
    if (!choices.length) { return undefined; }
    const selected = await vscode.window.showQuickPick(choices, {
      title: 'Scarp Testing project',
      placeHolder: 'Choose a trusted local project',
      matchOnDescription: true,
      matchOnDetail: true,
    });
    return selected?.project;
  }

  private async runHistory(): Promise<void> {
    if (!this.trusted()) { return; }
    const project = await this.chooseProject(true);
    if (!project || !this.trusted()) {
      if (!this.history.list().length) {
        void vscode.window.showInformationMessage('No Scarp test sessions are available. Open Testing and run an existing project first.');
      }
      return;
    }
    const recorded = this.history.list(project.item.id);
    if (!recorded.length) { return; }
    const selected = await vscode.window.showQuickPick(recorded.map(describeRun), {
      title: 'Scarp Testing history · ' + project.item.label,
      placeHolder: 'Choose an observed run',
      matchOnDetail: true,
      matchOnDescription: true,
    });
    if (!selected || !this.trusted()) { return; }
    const current = this.history.get(selected.note.id);
    if (!current) { return; }
    const actions: PickAction[] = [
      { action: 'text', label: 'Open read-only result', detail: 'Local readable outcome, failure categories, and unrun tests.' },
      { action: 'summary', label: 'Copy redacted summary', detail: 'Compiler version, totals and categories only. No filenames.' },
      { action: 'relative', label: 'Copy summary with relative test names', detail: 'May reveal local test naming. Never includes source or absolute paths.' },
    ];
    if (recorded.some(item => item.startedAt < current.startedAt && item.project === current.project)) {
      actions.splice(1, 0, { action: 'compare', label: 'Compare against an older result',
        detail: 'Shows observed regressions, fixes, and tests that were not repeated.' });
    }
    if (current.observations.some(item => item.result === 'failed')) {
      actions.splice(1, 0, { action: 'rerun', label: 'Run previously failing tests…',
        detail: 'Checks current discovery and asks before running code.' });
    }
    const action = await vscode.window.showQuickPick(actions, { title: 'Scarp Testing result action' });
    if (!action || !this.trusted()) { return; }
    if (!this.history.get(current.id)) { return; }
    const live = this.actions.currentProjects().find(candidate => candidate.item.id === project.item.id);
    if (!live) { return; }
    switch (action.action) {
      case 'text':
        await this.reportDocs.show('run', runReport(project.item.label, current));
        break;
      case 'compare':
        await this.compare(project, current);
        break;
      case 'rerun':
        await this.rerun(live, current);
        break;
      case 'summary':
      case 'relative':
        await vscode.env.clipboard.writeText(exportRun(current, { includeRelativePaths: action.action === 'relative' }));
        void vscode.window.showInformationMessage('Scarp test summary copied.');
        break;
      case 'clear':
        await this.clearHistory();
        break;
    }
  }

  private async compare(project: CurrentProject, note: RunNote): Promise<void> {
    const candidates = this.history.list(project.item.id).filter(item => item.startedAt < note.startedAt);
    const reference = await vscode.window.showQuickPick(candidates.map(describeRun), {
      title: 'Compare with an older Scarp test run',
      placeHolder: 'Choose the baseline',
      matchOnDescription: true,
    });
    if (!reference || !this.trusted() || !this.history.get(reference.note.id) ||
        !this.history.get(note.id)) { return; }
    await this.reportDocs.show('comparison', comparisonReport(project.item.label, reference.note, note));
  }

  private async rerun(project: CurrentProject, note: RunNote): Promise<void> {
    if (!project.inventory) {
      const open = 'Open Testing';
      const next = await vscode.window.showInformationMessage(
        'Refresh the project’s current Scarp test inventory before retrying old failures.', open
      );
      if (next === open && this.trusted()) { await this.actions.openNativeView(); }
      return;
    }
    const selection = retestInstructions(note, project.inventory);
    if (!selection.selected.length) {
      void vscode.window.showInformationMessage(selection.explained);
      return;
    }
    const run = 'Run ' + selection.selected.length + ' tests';
    const choice = await vscode.window.showInformationMessage(
      selection.explained,
      {
        modal: true,
        detail: selection.selected.join('\n'),
      },
      run,
      CANCEL,
    );
    if (choice !== run || !this.trusted()) { return; }
    // Test controller independently revalidates every path and checks current
    // input/compiler state before executing, even after this confirmation.
    await this.actions.rerun(project.item.id, selection.selected);
  }

  private async clearHistory(): Promise<void> {
    if (!this.trusted()) { return; }
    const count = this.history.list().length;
    if (!count) {
      void vscode.window.showInformationMessage('There is no local Scarp test history to clear.');
      return;
    }
    const choice = await vscode.window.showWarningMessage(
      'Clear all local Scarp test history for this workspace?',
      { modal: true, detail: 'This does not delete sources, fixtures, Git history, or current VS Code Testing results.' },
      CLEAR,
      CANCEL,
    );
    if (choice !== CLEAR || !this.trusted()) { return; }
    this.history.clear();
    await this.history.settled();
    void vscode.window.showInformationMessage('Local Scarp test history cleared.');
  }

  private async readiness(): Promise<void> {
    if (!this.trusted()) { return; }
    const matrix = this.actions.readiness().map(item => ({
      ...item,
      last: this.history.list(item.project.id)[0],
    }));
    await this.reportDocs.show('readiness', workspaceReport(matrix, this.actions.readinessCapped()));
  }
}

export function registerScarpTestHistory(
  context: vscode.ExtensionContext,
  actions: TestHistoryActions,
  output: vscode.OutputChannel,
): {
  remember(result: ProjectCompletion, snapshot?: ProjectDiskSnapshot): void;
  dispose(): void;
} {
  return new ScarpHistoryAttachedHost(context, actions, output);
}
