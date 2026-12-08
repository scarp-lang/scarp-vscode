import * as path from 'node:path';

export type ScarpManifestKind = 'declarative-v2' | 'legacy-v1';
export type ScarpCatalogIssueKind =
  'oversized' | 'unsafe-path' | 'unrecognized' |
  'missing-entry' | 'duplicate' | 'limit';
export interface ScarpCatalogIssue {
  readonly manifest: string;
  readonly kind: ScarpCatalogIssueKind;
  readonly detail: string;
}
export interface ScarpProjectCandidate {
  /** Workspace-root-relative, forward-slash path to manifest on disk. */
  readonly filename: string;
  readonly content: string;
}
export interface ScarpProjectDescription {
  readonly manifest: string;
  readonly root: string;
  readonly kind: ScarpManifestKind;
  readonly name: string;
  readonly entry: string;
  readonly version?: string;
}
export interface ScarpProjectCatalog {
  readonly projects: readonly ScarpProjectDescription[];
  readonly issues: readonly ScarpCatalogIssue[];
}
export interface ScarpCatalogOptions {
  readonly maxManifests?: number;
  readonly maxManifestBytes?: number;
}
const MAX_MANIFESTS = 256;
const MAX_MANIFEST_BYTES = 4096;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const LOWERCASE_MANIFEST = 'scarp.project';
const LEGACY_MANIFEST = 'Scarp.project';
const MAX_V2_TOKENS = 16;

function bounded(value: number | undefined, defaultValue: number): number {
  return value === undefined ? defaultValue :
    Number.isSafeInteger(value) && value > 0 ? value : 0;
}
function safeRelative(value: string): boolean {
  if (!value || path.posix.isAbsolute(value) ||
      value.includes('\\') || value.includes(':') ||
      /\p{Cc}/u.test(value) || value.includes('%')) { return false; }
  return value.split('/').every(part =>
    part.length > 0 && part !== '.' && part !== '..');
}
function safeManifest(filename: string): boolean {
  return safeRelative(filename) && (
    filename === 'scarp.project' || filename.endsWith('/scarp.project') ||
    filename === 'Scarp.project' || filename.endsWith('/Scarp.project')
  );
}
function extractEntry(value: string): string | undefined {
  return safeRelative(value) && value.endsWith('.srp') &&
    Buffer.byteLength(value, 'utf8') <= 512 ? value : undefined;
}
function sanitizedLines(content: string): string[] {
  // The catalog is a preview rather than a complete grammar parser.
  // Strip only full-line comments; do not decode escapes or expressions.
  return content.split(/\r\n|\r|\n/)
    .map(line => line.trim()).filter(line =>
      line.length > 0 && !line.startsWith('//'));
}
function scanV2(content: string): string[] | undefined {
  // A supported manifest contains at most 16 significant tokens: its name,
  // braces, the three fields, and an optional empty dependencies block.
  // Sticky matching rejects unknown input instead of skipping past it.
  const scan = /([ \t\r\n\f]+|\/\/[^\n]*)|"[^"\\\r\n]*"|[A-Za-z][\w-]*|[{}:]/y;
  scan.lastIndex = content.startsWith('\ufeff') ? 1 : 0;
  const tokens: string[] = [];
  while (scan.lastIndex < content.length) {
    const match = scan.exec(content);
    if (!match) { return undefined; }
    if (match[1] !== undefined) { continue; }
    if (tokens.length === MAX_V2_TOKENS) { return undefined; }
    tokens.push(match[0]);
  }
  return tokens;
}

function quotedToken(token: string | undefined): string | undefined {
  return token?.startsWith('"') ? token.slice(1, -1) : undefined;
}

function validV2Version(value: string): boolean {
  const match = SEMVER.exec(value);
  return !!match && !match[1]?.split('.').some(part => /^0\d+$/.test(part));
}

function validV2Name(value: string): boolean {
  return value.length > 0 && Buffer.byteLength(value, 'utf8') <= 96 &&
    value.trim() === value && !/[\p{Cc}:\/\\]/u.test(value);
}

function parseV2(content: string): Omit<ScarpProjectDescription,
  'manifest' | 'root' | 'kind'> | undefined {
  const tokens = scanV2(content);
  if (!tokens || tokens[0] !== 'project' || tokens[2] !== '{' ||
      tokens[tokens.length - 1] !== '}') { return undefined; }
  const name = quotedToken(tokens[1]);
  if (!name || !validV2Name(name)) { return undefined; }

  let entry: string | undefined;
  let version: string | undefined;
  let projectType: string | undefined;
  let dependencies = false;
  for (let i = 3; i < tokens.length - 1; i += 3) {
    // Every supported field or empty dependency block is three tokens.
    if (i + 2 >= tokens.length - 1) { return undefined; }
    if (tokens[i] === 'dependencies') {
      if (dependencies || tokens[i + 1] !== '{' || tokens[i + 2] !== '}') {
        return undefined;
      }
      dependencies = true;
      continue;
    }
    const value = quotedToken(tokens[i + 2]);
    if (tokens[i + 1] !== ':' || value === undefined) { return undefined; }
    switch (tokens[i]) {
      case 'version':
        if (version !== undefined || !validV2Version(value)) { return undefined; }
        version = value;
        break;
      case 'entry':
        if (entry !== undefined) { return undefined; }
        entry = extractEntry(value);
        if (!entry) { return undefined; }
        break;
      case 'type':
        if (projectType !== undefined) { return undefined; }
        projectType = value;
        break;
      default:
        return undefined;
    }
  }
  if (!version || !entry || projectType !== 'application') { return undefined; }
  return { name, version, entry };
}
function parseLegacy(content: string): Omit<ScarpProjectDescription,
  'manifest' | 'root' | 'kind'> | undefined {
  const lines = sanitizedLines(content);
  if (lines.length < 3 || lines.length > 8 ||
      lines[0] !== 'scarp-project: 1') { return undefined; }
  let name: string | undefined;
  let entry: string | undefined;
  for (const line of lines.slice(1)) {
    const field = /^(name|entry):\s*(\S.*)$/.exec(line);
    if (!field) { return undefined; }
    if (field[1] === 'name') {
      if (name !== undefined || !IDENTIFIER.test(field[2])) { return undefined; }
      name = field[2];
    } else {
      if (entry !== undefined) { return undefined; }
      entry = extractEntry(field[2]);
      if (!entry) { return undefined; }
    }
  }
  return name && entry ? { name, entry } : undefined;
}
function preferredManifestKey(filename: string): string {
  if (filename !== LEGACY_MANIFEST && !filename.endsWith('/' + LEGACY_MANIFEST)) {
    return filename;
  }
  return filename.slice(0, -LEGACY_MANIFEST.length) + LOWERCASE_MANIFEST;
}

function compareCandidates(a: ScarpProjectCandidate, b: ScarpProjectCandidate): number {
  const first = preferredManifestKey(a.filename);
  const second = preferredManifestKey(b.filename);
  if (first !== second) {
    return first.localeCompare(second) || (first < second ? -1 : 1);
  }
  // When both filename spellings exist in a folder, the CLI exclusively
  // selects the lowercase form even if its content is invalid.
  return Number(a.filename !== first) - Number(b.filename !== second);
}

/**
 * Offline catalog of compiler-written project manifests within a selected
 * workspace. No source execution, dependency loading or semantic validation.
 * The official compiler remains the authority for actual project validity.
 */
export function catalogScarpProjects(
  candidates: readonly ScarpProjectCandidate[],
  options: ScarpCatalogOptions = {}
): ScarpProjectCatalog {
  const maxManifests = bounded(options.maxManifests, MAX_MANIFESTS);
  const maxBytes = bounded(options.maxManifestBytes, MAX_MANIFEST_BYTES);
  const projects: ScarpProjectDescription[] = [];
  const issues: ScarpCatalogIssue[] = [];
  if (!maxManifests || !maxBytes) {
    return {
      projects, issues: [{
        manifest: '', kind: 'limit', detail: 'Invalid manifest catalog limits.'
      }]
    };
  }
  const selectedRoots = new Set<string>();
  let examined = 0;
  for (const candidate of [...candidates].sort(compareCandidates)) {
    if (examined >= maxManifests) {
      issues.push({
        manifest: '', kind: 'limit', detail: 'Manifest count exceeded.'
      });
      break;
    }
    examined++;
    if (!safeManifest(candidate.filename)) {
      issues.push({
        manifest: candidate.filename, kind: 'unsafe-path',
        detail: 'Manifest must be a safe workspace-relative Scarp filename.'
      });
      continue;
    }
    const dirname = path.posix.dirname(candidate.filename);
    const root = dirname === '.' ? '' : dirname;
    if (selectedRoots.has(root)) {
      issues.push({
        manifest: candidate.filename, kind: 'duplicate',
        detail: 'Another Scarp manifest takes precedence in this workspace folder.'
      });
      continue;
    }
    selectedRoots.add(root);
    if (Buffer.byteLength(candidate.content, 'utf8') > maxBytes) {
      issues.push({
        manifest: candidate.filename, kind: 'oversized',
        detail: 'Manifest exceeds bounded preview size.'
      });
      continue;
    }
    const kind: ScarpManifestKind = candidate.filename.endsWith('scarp.project')
      ? 'declarative-v2' : 'legacy-v1';
    const data = kind === 'declarative-v2'
      ? parseV2(candidate.content) : parseLegacy(candidate.content);
    if (!data) {
      issues.push({
        manifest: candidate.filename, kind: 'unrecognized',
        detail: 'Manifest is not a recognized compiler scaffold format.'
      });
      continue;
    }
    const description: ScarpProjectDescription = {
      manifest: candidate.filename, root, kind,
      name: data.name, entry: data.entry, version: data.version
    };
    projects.push(description);
  }
  return { projects, issues };
}
export function projectEntryPath(
  project: ScarpProjectDescription
): string | undefined {
  if (!safeRelative(project.entry) ||
      project.root && !safeRelative(project.root)) {
    return undefined;
  }
  return project.root ? project.root + '/' + project.entry : project.entry;
}
