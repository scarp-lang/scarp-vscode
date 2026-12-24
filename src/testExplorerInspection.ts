/** Read-only editor operations for exact Scarp test plans and fixtures. */
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as vscode from 'vscode';
import type { BigIntStats, Stats } from 'node:fs';
import {
  FIXTURE_PREVIEW_BYTE_LIMIT, fixtureInputs, fixtureReport, inspectFixtureBytes,
  type FixtureEvidence, type FixtureInput
} from './testFixtureEvidence';
import type { DiscoveryResult } from './testExplorerCoordinator';
import type { ListedCase } from './testExplorerProtocol';
import type { TestPlan } from './testExplorerSelection';
import {
  asPathKey, hasDirtyTestDocuments, projectFileUri, sameFileName, testFixtureInput,
  testProjectAllowed, type TestWorkspaceProject
} from './testExplorerWorkspace';
import { planReport } from './testExplorerReport';
import { LocalReportDocuments } from './testExplorerHistoryUi';

interface CatalogChoice {
  readonly item: TestWorkspaceProject;
  readonly inventory?: readonly ListedCase[];
}

interface AvailableProject extends CatalogChoice {
  readonly inventory: readonly ListedCase[];
}

interface TestingInspectorPorts {
  catalog(): readonly CatalogChoice[];
  pin(projectId: string): DiscoveryResult | undefined;
  previewPlan(project: TestWorkspaceProject, include: readonly string[] | undefined): Promise<TestPlan>;
  current(project: TestWorkspaceProject, found: DiscoveryResult): boolean;
  refreshView(): Promise<void>;
}

const PREVIEW_PROJECT = 'Whole project';
const CHOOSE_TESTS = 'Choose individual tests';
const MAX_TOTAL_READ_BYTES = FIXTURE_PREVIEW_BYTE_LIMIT * 3;

function isMissing(value: unknown): boolean {
  const error = value as NodeJS.ErrnoException | undefined;
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function identity(file: BigIntStats): string {
  return [file.dev, file.ino, file.mode, file.size, file.mtimeNs, file.ctimeNs].join(':');
}

function locallyAllowed(project: TestWorkspaceProject, absolute: string): boolean {
  return testProjectAllowed(project) && testFixtureInput(project.root, absolute);
}

function previewStatus(input: FixtureInput, status: FixtureEvidence['status'], detail?: string): FixtureEvidence {
  return { ...input, status, detail };
}

async function fileProbe(absolute: string): Promise<Stats | undefined> {
  try {
    return await fs.lstat(absolute);
  } catch (error) {
    if (isMissing(error)) { return undefined; }
    throw error;
  }
}

async function stableFixtureRead(
  project: TestWorkspaceProject, input: FixtureInput, stillFresh: () => boolean
): Promise<FixtureEvidence> {
  const absolute = path.join(project.root, input.relative);
  if (!stillFresh() || !locallyAllowed(project, absolute)) {
    return previewStatus(input, 'unavailable', 'The selected fixture is not part of an approved local project.');
  }
  const folder = path.dirname(absolute);
  try {
    // Resolve the fixture directory before reporting a missing file. An absent
    // "fixture" behind a junction or symlink is not a local project absence.
    const directory = await fs.lstat(folder).catch((error: unknown) => {
      if (isMissing(error)) { return undefined; }
      throw error;
    });
    if (!directory || !directory.isDirectory() || directory.isSymbolicLink()) {
      return previewStatus(input, 'unavailable', 'The local test directory is absent or redirected.');
    }
    const [realRoot, realFolder] = await Promise.all([fs.realpath(project.root), fs.realpath(folder)]);
    if (!sameFileName(path.join(realRoot, 'tests'), realFolder)) {
      return previewStatus(input, 'unavailable', 'The fixture directory resolves outside the selected test directory.');
    }
    const offered = await fileProbe(absolute);
    if (!stillFresh()) { return previewStatus(input, 'unavailable', 'The test inventory changed during inspection.'); }
    if (!offered) { return previewStatus(input, 'missing'); }
    if (!offered.isFile() || offered.isSymbolicLink()) {
      return previewStatus(input, 'unavailable', 'Only ordinary local Scarp fixture files are shown.');
    }
    if (offered.size > FIXTURE_PREVIEW_BYTE_LIMIT) {
      return { ...input, status: 'too-large', byteLength: offered.size };
    }
    const uri = await projectFileUri(project, input.relative);
    if (!uri || asPathKey(uri.fsPath) !== asPathKey(absolute)) {
      return previewStatus(input, 'unavailable', 'The fixture path changed during inspection.');
    }
    const direct = await fs.lstat(absolute, { bigint: true });
    if (!direct.isFile() || direct.isSymbolicLink() || direct.size > BigInt(FIXTURE_PREVIEW_BYTE_LIMIT)) {
      return previewStatus(input, 'unavailable', 'The file changed before the bounded read.');
    }
    const handle = await fs.open(absolute, 'r');
    try {
      const original = await handle.stat({ bigint: true });
      if (!original.isFile() || identity(original) !== identity(direct) || !stillFresh()) {
        return previewStatus(input, 'unavailable', 'The opened fixture differs from the verified local file.');
      }
      const byteLength = Number(original.size);
      const buf = Buffer.alloc(byteLength + 1);
      let read = 0;
      while (read < buf.length) {
        const part = await handle.read(buf, read, buf.length - read, read);
        if (part.bytesRead === 0) { break; }
        read += part.bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      const finalPath = await fs.lstat(absolute, { bigint: true });
      if (read !== byteLength || identity(original) !== identity(after) ||
          identity(after) !== identity(finalPath) || !stillFresh()) {
        return previewStatus(input, 'unavailable', 'The fixture changed during the bounded read.');
      }
      return inspectFixtureBytes(input, buf.subarray(0, read));
    } finally {
      await handle.close();
    }
  } catch {
    return previewStatus(input, 'unavailable', 'Cannot read this ordinary local fixture.');
  }
}

export class NativeTestInspection implements vscode.Disposable {
  private readonly texts = new LocalReportDocuments(['fixture', 'plan']);
  private readonly resources: vscode.Disposable[] = [];
  private busy = false;
  private stopped = false;

  constructor(private readonly ports: TestingInspectorPorts) {
    this.resources.push(
      this.texts,
      vscode.commands.registerCommand('scarp.inspectTestFixtures', () => this.perform('fixture')),
      vscode.commands.registerCommand('scarp.previewTestSelection', () => this.perform('plan')),
    );
  }

  dispose(): void {
    this.stopped = true;
    this.resources.splice(0).forEach(resource => resource.dispose());
  }

  private async projectChoice(): Promise<AvailableProject | undefined> {
    const projects = this.ports.catalog().filter((choice): choice is AvailableProject =>
      testProjectAllowed(choice.item) && !!choice.inventory?.length);
    if (!projects.length) {
      const open = 'Open Testing';
      const next = await vscode.window.showInformationMessage(
        'Expand a Scarp project in Testing to get a current test inventory.', open
      );
      if (next === open && vscode.workspace.isTrusted) { await this.ports.refreshView(); }
      return undefined;
    }
    if (projects.length === 1) { return projects[0]; }
    const picked = await vscode.window.showQuickPick(projects.map(project => ({
      label: project.item.label,
      description: project.inventory.length + ' discovered tests',
      detail: project.item.shortPath,
      project,
    })), {
      title: 'Scarp test project',
      placeHolder: 'Select a current native Testing project',
      matchOnDetail: true,
    });
    return picked?.project;
  }

  private async perform(operation: 'fixture' | 'plan'): Promise<void> {
    if (this.stopped || this.busy || !vscode.workspace.isTrusted) { return; }
    this.busy = true;
    try {
      const project = await this.projectChoice();
      if (!project || this.stopped || !testProjectAllowed(project.item)) { return; }
      const found = this.ports.pin(project.item.id);
      if (!found || found.inventory !== project.inventory) {
        throw new Error('The test inventory changed while choosing a project. Refresh the Testing view.');
      }
      const stillFresh = (): boolean => !this.stopped && this.ports.current(project.item, found) &&
        !hasDirtyTestDocuments(project.item);
      if (!stillFresh()) { throw new Error('Save Scarp test inputs and refresh before inspection.'); }
      if (operation === 'fixture') {
        await this.inspect(project, stillFresh);
      } else {
        await this.dryPlan(project, found, stillFresh);
      }
    } catch (error) {
      if (!this.stopped) {
        void vscode.window.showWarningMessage(error instanceof Error ? error.message : 'Scarp inspection could not finish.');
      }
    } finally {
      this.busy = false;
    }
  }

  private async inspect(
    project: AvailableProject, stillFresh: () => boolean
  ): Promise<void> {
    const choice = await vscode.window.showQuickPick(project.inventory.map(item => ({
      label: item.basename,
      detail: item.path,
      item,
    })), {
      title: 'Inspect exact Scarp test fixture bytes',
      placeHolder: 'Choose one discovered test',
      matchOnDetail: true,
    });
    if (!choice || !stillFresh()) { return; }
    const files = fixtureInputs(choice.item.path, { windowsPaths: process.platform === 'win32' });
    const report: FixtureEvidence[] = [];
    let bytes = 0;
    for (const file of files) {
      const proof = await stableFixtureRead(project.item, file, stillFresh);
      if (proof.status === 'local-bytes' || proof.status === 'invalid-utf8') { bytes += proof.byteLength ?? 0; }
      if (bytes > MAX_TOTAL_READ_BYTES) { throw new Error('Scarp fixture inspection exceeded its byte budget.'); }
      report.push(proof);
    }
    await this.texts.show('fixture', fixtureReport(choice.item.path, report, stillFresh()));
  }

  private async dryPlan(
    project: AvailableProject, start: DiscoveryResult, stillFresh: () => boolean
  ): Promise<void> {
    const choice = await vscode.window.showQuickPick([PREVIEW_PROJECT, CHOOSE_TESTS], {
      title: 'Preview Scarp Testing execution plan',
      placeHolder: 'Read-only: no Scarp tests will execute',
    });
    if (!choice || !stillFresh()) { return; }
    let paths: string[] | undefined;
    if (choice === CHOOSE_TESTS) {
      const selected = await vscode.window.showQuickPick(project.inventory.map(test => ({
        label: test.basename, detail: test.path, path: test.path,
      })), {
        title: 'Select exact tests for a dry run',
        canPickMany: true,
        matchOnDetail: true,
      });
      if (!selected?.length || !stillFresh()) { return; }
      paths = selected.map(item => item.path);
    }
    const verified = await this.ports.previewPlan(project.item, paths);
    if (!stillFresh()) { return; }
    await this.texts.show('plan', planReport(project.item.label, verified, start.compiler.version));
  }
}
