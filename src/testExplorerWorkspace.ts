/** Local filesystem/workspace projection for Scarp Testing. */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { isWithinProject } from './projectChangeTracker';
import { findProjectManifest, isProjectManifestName, projectManifestGlob } from './projectManifest';
import type { TestProjectIdentity } from './testExplorerCoordinator';
import type { Position } from './testExplorerProtocol';
import { utf16OffsetForScalarColumn } from './diagnostics';

const MAX_PROJECTS = 40;
const MAX_FOLDERS = 20;
const MAX_LOCATABLE_BYTES = 1024 * 1024;
const MAX_RELATIVE_DEPTH = 20;
const TEST_FIXTURE = /\.(?:stdin|stdout|stderr)$/u;
const NOTHING_TO_MONITOR = '{**/.git/**,**/node_modules/**,**/target/**,**/dist/**,**/.cache/**}';

export interface TestWorkspaceProject extends TestProjectIdentity {
  readonly manifest: string;
  readonly workspace: vscode.WorkspaceFolder;
  readonly rootUri: vscode.Uri;
  readonly shortPath: string;
}

export interface WorkspaceScan {
  readonly offered: readonly TestWorkspaceProject[];
  readonly capped: boolean;
  readonly inaccessible: number;
  readonly reason?: 'trust' | 'empty';
}

export function asPathKey(file: string): string {
  const normal = path.normalize(file);
  return process.platform === 'win32' ? normal.toLowerCase() : normal;
}

export function sameFileName(a: string, b: string): boolean {
  return asPathKey(a) === asPathKey(b);
}

export function testFixtureInput(root: string, absolute: string): boolean {
  const file = path.relative(root, absolute);
  if (!file || path.isAbsolute(file)) { return false; }
  const relative = file.split(path.sep);
  return relative.length === 2 && relative[0] === 'tests' && TEST_FIXTURE.test(relative[1].toLowerCase());
}

export function projectTestingInput(root: string, absolute: string): boolean {
  if (!isWithinProject(root, absolute)) { return false; }
  return path.extname(absolute).toLowerCase() === '.srp' ||
    isProjectManifestName(path.basename(absolute)) ||
    testFixtureInput(root, absolute);
}

export function hasDirtyTestDocuments(project: TestProjectIdentity): boolean {
  return vscode.workspace.textDocuments.some(doc => doc.uri.scheme === 'file' && doc.isDirty &&
    projectTestingInput(project.root, doc.uri.fsPath));
}

function stillInWorkspace(item: TestWorkspaceProject): boolean {
  return vscode.workspace.workspaceFolders?.some(candidate =>
    candidate.uri.scheme === 'file' && candidate.uri.toString() === item.workspace.uri.toString()) === true;
}

export function testProjectAllowed(item: TestWorkspaceProject): boolean {
  return vscode.workspace.isTrusted && item.rootUri.scheme === 'file' && stillInWorkspace(item) &&
    isWithinProject(item.workspace.uri.fsPath, item.root);
}

function check(signal?: AbortSignal): void {
  if (signal?.aborted) { throw new Error('Scarp project inventory was cancelled.'); }
}

async function validateCandidate(
  manifest: vscode.Uri, folder: vscode.WorkspaceFolder, canonicalFolder: string, nestedFolders: readonly string[]
): Promise<TestWorkspaceProject | undefined> {
  if (manifest.scheme !== 'file' || !isProjectManifestName(path.basename(manifest.fsPath))) {
    return undefined;
  }
  const root = path.dirname(manifest.fsPath);
  if (!isWithinProject(folder.uri.fsPath, root) ||
      nestedFolders.some(other => !sameFileName(other, folder.uri.fsPath) &&
        isWithinProject(folder.uri.fsPath, other) && isWithinProject(other, root))) {
    // In multi-root workspaces the deepest explicitly open folder owns a project.
    return undefined;
  }
  const relative = path.relative(folder.uri.fsPath, root);
  if (relative.split(path.sep).length > MAX_RELATIVE_DEPTH) { return undefined; }

  const direct = await fs.lstat(root).catch(() => undefined);
  if (!direct?.isDirectory() || direct.isSymbolicLink()) { return undefined; }
  const canonical = await fs.realpath(root).catch(() => undefined);
  if (!canonical || !isWithinProject(canonicalFolder, canonical)) { return undefined; }
  // Validate every intermediate segment by comparing the resolved root against
  // the expected location, not just its final basename; reject redirected trees.
  if (!sameFileName(path.join(canonicalFolder, relative), canonical)) { return undefined; }

  const name = await findProjectManifest(root).catch(() => undefined);
  if (!name || !isProjectManifestName(name)) { return undefined; }
  const preferred = path.join(root, name);
  if (!sameFileName(preferred, manifest.fsPath)) { return undefined; }
  const rootUri = vscode.Uri.file(root);
  const friendly = relative.split(path.sep).filter(Boolean).join('/');
  return {
    id: 'scarp-project:' + folder.uri.toString() + ':' + friendly,
    label: friendly ? folder.name + ' / ' + friendly : folder.name,
    root,
    rootUri,
    manifest: preferred,
    shortPath: friendly || '.',
    workspace: folder,
  };
}

function listOrder(a: TestWorkspaceProject, b: TestWorkspaceProject): number {
  if (a.workspace.index !== b.workspace.index) { return a.workspace.index - b.workspace.index; }
  if (a.shortPath === b.shortPath) { return 0; }
  if (a.shortPath === '.') { return -1; }
  if (b.shortPath === '.') { return 1; }
  return a.shortPath < b.shortPath ? -1 : 1;
}

export async function scanScarpTestProjects(token: vscode.CancellationToken, signal?: AbortSignal): Promise<WorkspaceScan> {
  if (!vscode.workspace.isTrusted) {
    return { offered: [], capped: false, inaccessible: 0, reason: 'trust' };
  }
  const folders = (vscode.workspace.workspaceFolders ?? []).filter(folder => folder.uri.scheme === 'file');
  if (!folders.length) {
    return { offered: [], capped: false, inaccessible: 0, reason: 'empty' };
  }
  const paths = folders.map(folder => folder.uri.fsPath);
  const byCanonical = new Map<string, TestWorkspaceProject>();
  let capped = folders.length > MAX_FOLDERS;
  let inaccessible = 0;

  for (const folder of folders.slice(0, MAX_FOLDERS)) {
    check(signal);
    if (token.isCancellationRequested || !vscode.workspace.isTrusted) { break; }
    if (byCanonical.size >= MAX_PROJECTS) { capped = true; break; }
    const canonicalFolder = await fs.realpath(folder.uri.fsPath).catch(() => undefined);
    if (!canonicalFolder) { inaccessible += 1; continue; }

    // Read the root explicitly: file association and project defaults can
    // exclude a root manifest from workspace glob results.
    const primary = await findProjectManifest(folder.uri.fsPath).catch(() => undefined);
    const supplied = await vscode.workspace.findFiles(
      new vscode.RelativePattern(folder, '**/' + projectManifestGlob),
      NOTHING_TO_MONITOR,
      MAX_PROJECTS * 2 + 1,
      token
    );
    if (supplied.length > MAX_PROJECTS * 2) { capped = true; }
    const candidates = primary ? [vscode.Uri.file(path.join(folder.uri.fsPath, primary)), ...supplied] : supplied;
    for (const manifest of candidates) {
      check(signal);
      if (token.isCancellationRequested || !vscode.workspace.isTrusted) { break; }
      const projected = await validateCandidate(manifest, folder, canonicalFolder, paths);
      if (!projected) { continue; }
      const key = asPathKey(path.join(canonicalFolder, path.relative(folder.uri.fsPath, projected.root)));
      if (byCanonical.has(key)) { continue; }
      if (byCanonical.size >= MAX_PROJECTS) { capped = true; break; }
      byCanonical.set(key, projected);
    }
  }
  check(signal);
  if (token.isCancellationRequested || !vscode.workspace.isTrusted) {
    throw new Error('Scarp project inventory was cancelled.');
  }
  return { offered: [...byCanonical.values()].sort(listOrder), capped, inaccessible };
}

/** Convert only ordinary files inside the currently approved local project. */
export async function projectFileUri(project: TestWorkspaceProject, relative: string): Promise<vscode.Uri | undefined> {
  if (!testProjectAllowed(project) || path.isAbsolute(relative)) { return undefined; }
  const target = path.resolve(project.root, relative);
  if (!isWithinProject(project.root, target) || sameFileName(project.root, target)) { return undefined; }
  const root = await fs.realpath(project.root).catch(() => undefined);
  const actual = await fs.realpath(target).catch(() => undefined);
  if (!root || !actual || !isWithinProject(root, actual) ||
      !sameFileName(path.join(root, path.relative(project.root, target)), actual)) {
    return undefined;
  }
  const stat = await fs.lstat(target).catch(() => undefined);
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > MAX_LOCATABLE_BYTES) { return undefined; }
  return vscode.Uri.file(target);
}

function isInsideActualLine(text: string, location: Position): boolean {
  // Permit the end-of-line position; count Unicode scalars, not JS code units.
  return location.column >= 1 && location.column <= Array.from(text).length + 1;
}

/**
 * Positions in a structured Scarp diagnostic are one-based Unicode scalar
 * columns. Refuse unknown coordinates instead of clamping to an unrelated line.
 */
export async function testDiagnosticLocation(
  project: TestWorkspaceProject, relative: string, start: Position, end: Position
): Promise<vscode.Location | undefined> {
  if (hasDirtyTestDocuments(project)) { return undefined; }
  const uri = await projectFileUri(project, relative);
  if (!uri) { return undefined; }
  const data = await fs.readFile(uri.fsPath).catch(() => undefined);
  if (!data || data.byteLength > MAX_LOCATABLE_BYTES) { return undefined; }
  let decoded: string;
  try {
    decoded = new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return undefined;
  }
  const lines = decoded.split(/\r?\n/);
  const from = lines[start.line - 1];
  const through = lines[end.line - 1];
  if (from === undefined || through === undefined || !isInsideActualLine(from, start) ||
      !isInsideActualLine(through, end) || !testProjectAllowed(project) || hasDirtyTestDocuments(project)) {
    return undefined;
  }
  return new vscode.Location(uri, new vscode.Range(
    start.line - 1, utf16OffsetForScalarColumn(from, start.column),
    end.line - 1, utf16OffsetForScalarColumn(through, end.column),
  ));
}
