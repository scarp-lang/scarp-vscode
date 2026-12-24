/** Explicit editor actions for ordinary sibling fixtures of a discovered test. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { fixtureInputs, type FixtureInput, type FixtureKind } from './testFixtureEvidence';
import type { ListedCase } from './testExplorerProtocol';
import {
  hasDirtyTestDocuments, projectFileUri, sameFileName, testFixtureInput,
  testProjectAllowed, type TestWorkspaceProject,
} from './testExplorerWorkspace';

interface DiscoveredProject {
  readonly item: TestWorkspaceProject;
  readonly inventory?: readonly ListedCase[];
}

interface FixtureActionPort {
  catalog(): readonly DiscoveredProject[];
  current(projectId: string): readonly ListedCase[] | undefined;
}

type FixtureState = 'existing' | 'missing' | 'unavailable';

interface ObservedFixture extends FixtureInput {
  readonly state: FixtureState;
}

interface SelectedTest {
  readonly item: TestWorkspaceProject;
  readonly discovery: readonly ListedCase[];
  readonly test: ListedCase;
}

interface CandidateAction extends vscode.QuickPickItem {
  readonly fixture: ObservedFixture;
  readonly intent: 'open' | 'create';
}

const CREATE = 'Create empty fixture';
const SAFE_UNAVAILABLE = 'This fixture is a link, outside the local project, inaccessible, or too large to open safely.';

function fixtureDescription(kind: FixtureKind): string {
  switch (kind) {
    case 'stdin': return 'Send the exact saved bytes to the Scarp test as its input.';
    case 'stdout': return 'Require standard output to match every saved byte, including the last newline.';
    case 'stderr': return 'Require standard error to match every saved byte, including the last newline.';
  }
}

function emptyMeaning(kind: FixtureKind): string {
  return kind === 'stdin'
    ? 'An empty .stdin file explicitly provides zero input bytes. It is distinct from a missing fixture.'
    : 'An empty expectation requires the corresponding stream to contain zero bytes. A missing file leaves that stream unasserted.';
}

function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
}

async function safeDirectory(project: TestWorkspaceProject): Promise<string | undefined> {
  if (!testProjectAllowed(project)) { return undefined; }
  const expected = path.join(project.root, 'tests');
  const disk = await fs.lstat(expected).catch(() => undefined);
  if (!disk?.isDirectory() || disk.isSymbolicLink()) { return undefined; }
  try {
    const [root, found] = await Promise.all([fs.realpath(project.root), fs.realpath(expected)]);
    return sameFileName(path.join(root, 'tests'), found) ? expected : undefined;
  } catch {
    return undefined;
  }
}

async function followedPath(
  project: TestWorkspaceProject, leaf: FixtureInput
): Promise<string | undefined> {
  const base = await safeDirectory(project);
  if (!base) { return undefined; }
  const absolute = path.resolve(project.root, leaf.relative);
  if (!sameFileName(path.dirname(absolute), base) || !testFixtureInput(project.root, absolute)) {
    return undefined;
  }
  return absolute;
}

async function detect(project: TestWorkspaceProject, leaf: FixtureInput): Promise<ObservedFixture> {
  const file = await followedPath(project, leaf);
  if (!file) { return { ...leaf, state: 'unavailable' }; }
  try {
    const found = await fs.lstat(file);
    const accessible = found.isFile() && !found.isSymbolicLink() &&
      await projectFileUri(project, leaf.relative) !== undefined;
    return { ...leaf, state: accessible ? 'existing' : 'unavailable' };
  } catch (error) {
    return { ...leaf, state: isNotFound(error) ? 'missing' : 'unavailable' };
  }
}

function pickFor(fixture: ObservedFixture): CandidateAction[] {
  if (fixture.state === 'unavailable') { return []; }
  const verb = fixture.state === 'missing' ? 'Create empty ' : 'Open ';
  return [{
    label: verb + '.' + fixture.kind,
    description: fixture.relative,
    detail: fixture.state === 'existing' ? fixtureDescription(fixture.kind) : emptyMeaning(fixture.kind),
    fixture,
    intent: fixture.state === 'existing' ? 'open' : 'create',
  }];
}

class FixtureActionError extends Error {
  constructor(readonly status: 'invalid' | 'changed' | 'already-exists' | 'unavailable', message: string) {
    super(message);
    this.name = 'FixtureActionError';
  }
}

function safeError(value: unknown): string {
  // Do not place a raw filesystem error (with machine paths) in a notification.
  return value instanceof FixtureActionError ? value.message :
    'Scarp could not complete the local test fixture action.';
}

async function addEmptyFile(
  project: TestWorkspaceProject, selected: FixtureInput, stillCurrent: () => boolean,
): Promise<vscode.Uri | undefined> {
  if (!stillCurrent() || hasDirtyTestDocuments(project)) {
    throw new FixtureActionError('changed', 'Save Scarp inputs and refresh Testing before creating a fixture.');
  }
  const before = await detect(project, selected);
  if (before.state === 'existing') {
    throw new FixtureActionError('already-exists', 'The fixture now exists. Nothing was overwritten.');
  }
  if (before.state !== 'missing') { throw new FixtureActionError('unavailable', SAFE_UNAVAILABLE); }
  const target = await followedPath(project, selected);
  if (!target || !stillCurrent()) {
    throw new FixtureActionError('changed', 'The selected test project changed. Nothing was created.');
  }
  // An exclusive create is the operation; a positive sniff above is not relied
  // on to prevent overwrites if another program creates the fixture meanwhile.
  try {
    const file = await fs.open(target, 'wx');
    await file.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new FixtureActionError('already-exists', 'The fixture appeared before the write. Nothing was overwritten.');
    }
    throw error;
  }
  // Our own new fixture may invalidate the cached testing inventory. It is
  // still useful to open this exact local file, without running any program.
  return projectFileUri(project, selected.relative);
}

export class ScarpFixtureActions implements vscode.Disposable {
  private readonly command: vscode.Disposable;
  private busy = false;
  private disposed = false;

  constructor(private readonly port: FixtureActionPort) {
    this.command = vscode.commands.registerCommand('scarp.editTestFixtures', () => this.open());
  }

  dispose(): void {
    this.disposed = true;
    this.command.dispose();
  }

  private async chooseTest(): Promise<SelectedTest | undefined> {
    const projects = this.port.catalog().filter(row => row.inventory?.length && testProjectAllowed(row.item));
    if (!projects.length) {
      void vscode.window.showInformationMessage('Discover a Scarp project’s tests before opening or creating fixtures.');
      return undefined;
    }
    // Prefer an exact discovered active test, not a filename match in an
    // unrelated root of a multi-folder workspace.
    const active = vscode.window.activeTextEditor?.document.uri;
    if (active?.scheme === 'file') {
      for (const candidate of projects) {
        const discovery = candidate.inventory ?? [];
        const found = discovery.find(test =>
          sameFileName(path.join(candidate.item.root, test.path), active.fsPath));
        if (found) { return { item: candidate.item, discovery, test: found }; }
      }
    }
    const choice = projects.length === 1 ? projects[0] : (await vscode.window.showQuickPick(
      projects.map(project => ({
        label: project.item.label,
        detail: project.item.shortPath,
        project,
      })), { title: 'Scarp test project for fixtures', matchOnDetail: true }
    ))?.project;
    if (!choice?.inventory?.length) { return undefined; }
    const selected = await vscode.window.showQuickPick(choice.inventory.map(test => ({
      label: test.basename,
      detail: test.path,
      test,
    })), { title: 'Scarp test to inspect or edit', matchOnDetail: true });
    return selected ? { item: choice.item, discovery: choice.inventory, test: selected.test } : undefined;
  }

  private current(selected: SelectedTest): boolean {
    return !this.disposed && testProjectAllowed(selected.item) &&
      this.port.current(selected.item.id) === selected.discovery &&
      selected.discovery.some(item => item.path === selected.test.path);
  }

  private async reveal(uri: vscode.Uri | undefined): Promise<void> {
    if (!uri || !vscode.workspace.isTrusted || this.disposed) {
      throw new FixtureActionError('unavailable', SAFE_UNAVAILABLE);
    }
    const document = await vscode.workspace.openTextDocument(uri);
    if (vscode.workspace.isTrusted && !this.disposed) {
      await vscode.window.showTextDocument(document);
    }
  }

  private async open(): Promise<void> {
    if (!vscode.workspace.isTrusted || this.disposed || this.busy) { return; }
    this.busy = true;
    try {
      const selected = await this.chooseTest();
      if (!selected || !this.current(selected)) { return; }
      const files = fixtureInputs(selected.test.path, { windowsPaths: process.platform === 'win32' });
      const results: ObservedFixture[] = [];
      for (const fixture of files) {
        const item = await detect(selected.item, fixture);
        if (!this.current(selected)) { return; }
        results.push(item);
      }
      const choices = results.flatMap(pickFor);
      if (!choices.length) {
        void vscode.window.showInformationMessage('No safe local sibling test fixtures can be opened or created.');
        return;
      }
      const picked = await vscode.window.showQuickPick(choices, {
        title: 'Scarp fixture action · ' + selected.test.basename,
        placeHolder: 'Open an ordinary fixture, or explicitly create a missing empty file',
        matchOnDetail: true,
      });
      if (!picked || !this.current(selected)) { return; }
      if (picked.intent === 'open') {
        await this.reveal(await projectFileUri(selected.item, picked.fixture.relative));
        return;
      }
      const confirmed = await vscode.window.showWarningMessage(
        'Create ' + picked.fixture.relative + '?',
        { modal: true, detail: emptyMeaning(picked.fixture.kind) + ' Existing files will never be overwritten.' },
        CREATE,
      );
      if (confirmed !== CREATE || !this.current(selected)) { return; }
      const created = await addEmptyFile(selected.item, picked.fixture, () => this.current(selected));
      await this.reveal(created);
    } catch (error) {
      if (!this.disposed) { void vscode.window.showWarningMessage(safeError(error)); }
    } finally {
      this.busy = false;
    }
  }
}
