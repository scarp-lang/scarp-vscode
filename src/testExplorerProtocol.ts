/**
 * Published Scarp test protocol. Treat reporting as data: never give arbitrary
 * compiler text authority to open a file, start a command, or mark a test passed.
 */
import type { ProcessResult } from './cli';
import { validProjectTestFilter } from './projectWorkflow';

export const SCARP_TEST_LIMIT = 64;
const MAX_REPORT_UTF8 = 1024 * 1024;
const MAX_DESCRIPTION = 1400;
const MAX_COORDINATE = 2_000_000;
const DISALLOWED_PATH = /[\\:\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;

export interface ReportPolicy {
  readonly windowsPaths?: boolean;
  readonly expectedVersion?: 1 | 2;
}

export interface ScarpTestCapabilities {
  readonly discovery: boolean;
  readonly execution: boolean;
  readonly v2: boolean;
}

export interface Position {
  readonly line: number;
  readonly column: number;
}

export interface ReportLocation {
  readonly path: string;
  readonly start: Position;
  readonly end: Position;
}

export interface ReportFailure {
  readonly message: string;
  readonly code?: string;
  readonly help?: string;
  readonly phase?: string;
  readonly at?: ReportLocation;
}

export interface ListedCase {
  readonly path: string;
  readonly basename: string;
}

export interface ExecutedCase extends ListedCase {
  readonly outcome: 'passed' | 'failed';
  readonly failure?: ReportFailure;
}

export type ProtocolStage = 'help' | 'list' | 'run' | 'selection';

export class TestProtocolError extends Error {
  constructor(readonly stage: ProtocolStage, message: string) {
    super(message);
    this.name = 'TestProtocolError';
  }
}

function fail(stage: ProtocolStage, message: string): never {
  throw new TestProtocolError(stage, message);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function sizeIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
}

function safeSegment(segment: string, windowsPaths: boolean): boolean {
  if (!segment || segment === '.' || segment === '..' ||
      Buffer.byteLength(segment, 'utf8') > 260 || DISALLOWED_PATH.test(segment)) {
    return false;
  }
  if (windowsPaths && (/[<>"|?*]/u.test(segment) || /[ .]$/u.test(segment) ||
      WINDOWS_RESERVED.test(segment))) {
    return false;
  }
  return true;
}

/** Display and identity retain exact Unicode; don't silently normalize source filenames. */
export function listedCase(value: unknown, policy: ReportPolicy = {}): ListedCase | undefined {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 320 ||
      !value.startsWith('tests/')) {
    return undefined;
  }
  const basename = value.slice('tests/'.length);
  if (basename.includes('/') || !basename.endsWith('.srp') || basename === '.srp' ||
      !safeSegment(basename, policy.windowsPaths === true)) {
    return undefined;
  }
  return { path: value, basename };
}

export function reportPathKey(relative: string, policy: ReportPolicy): string {
  return policy.windowsPaths === true ? relative.toLowerCase() : relative;
}

/** A compiler location may name an imported source; do not admit absolute paths. */
export function safeDiagnosticPath(value: unknown, policy: ReportPolicy): string | undefined {
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 1024 ||
      !value.toLowerCase().endsWith('.srp')) {
    return undefined;
  }
  // Official Windows reporting can use relative backslashes. Normalize only
  // diagnostic labels, never test identities returned from discovery.
  const canonical = value.replace(/\\/g, '/');
  const parts = canonical.split('/');
  if (parts.length > 24 || parts.some(part => !safeSegment(part, policy.windowsPaths === true))) {
    return undefined;
  }
  return canonical;
}

export function humanTestText(value: unknown, max = MAX_DESCRIPTION): string | undefined {
  if (typeof value !== 'string' || !value.length) {
    return undefined;
  }
  // Strip common terminal sequences and direction overrides; preserve actual
  // Unicode and line breaks. Do not pass output as command/Markdown markup.
  const clean = value
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu, '')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!clean) {
    return undefined;
  }
  const characters = Array.from(clean);
  return characters.length > max ? characters.slice(0, max).join('') + '…' : clean;
}

function positions(value: unknown): Position | undefined {
  const row = record(value);
  if (!row || !sizeIn(row.line, 1, MAX_COORDINATE) || !sizeIn(row.column, 1, MAX_COORDINATE)) {
    return undefined;
  }
  return { line: row.line, column: row.column };
}

function diagnosticLocation(value: unknown, policy: ReportPolicy): ReportLocation | undefined {
  const row = record(value);
  if (!row) { return undefined; }
  const path = safeDiagnosticPath(row.path, policy);
  const start = positions(row.start);
  const end = positions(row.end);
  if (!path || !start || !end ||
      end.line < start.line || (end.line === start.line && end.column < start.column)) {
    return undefined;
  }
  return { path, start, end };
}

function failureFor(item: Record<string, unknown>, sourceVersion: 1 | 2, policy: ReportPolicy): ReportFailure {
  if (sourceVersion === 1) {
    return {
      message: humanTestText(item.error) ?? 'Scarp reported an unsuccessful test.',
    };
  }
  const outer = record(item.diagnostic);
  const diag = outer?.schema_version === 1 ? outer : undefined;
  const code = typeof diag?.code === 'string' && /^[A-Z]\d{4}$/.test(diag.code)
    ? diag.code : undefined;
  const phase = typeof item.phase === 'string' && /^[a-z][a-z0-9_-]{0,31}$/u.test(item.phase)
    ? item.phase : undefined;
  const at = diag?.position_base === 1 && diag.column_encoding === 'unicode-scalar'
    ? diagnosticLocation(diag.primary, policy) : undefined;
  return {
    message: humanTestText(diag?.message) ?? 'Scarp reported an unsuccessful test.',
    code,
    phase,
    help: humanTestText(diag?.help, 380),
    at,
  };
}

function envelope(stdout: string, stage: 'list' | 'run', policy: ReportPolicy): {
  readonly version: 1 | 2;
  readonly rows: readonly unknown[];
  readonly passed: number;
  readonly failed: number;
} {
  if (!stdout || Buffer.byteLength(stdout, 'utf8') > MAX_REPORT_UTF8) {
    return fail(stage, 'Missing or oversized Scarp test report.');
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(stdout);
  } catch {
    return fail(stage, 'Scarp did not return a single JSON test report.');
  }
  const top = record(decoded);
  const version = top?.schema_version;
  const targetMode = stage === 'list' ? 'list' : 'run';
  if (!top || (version !== 1 && version !== 2) ||
      (policy.expectedVersion !== undefined && policy.expectedVersion !== version) ||
      top.mode !== targetMode || !sizeIn(top.discovered, 0, SCARP_TEST_LIMIT) ||
      !sizeIn(top.passed, 0, SCARP_TEST_LIMIT) || !sizeIn(top.failed, 0, SCARP_TEST_LIMIT) ||
      !Array.isArray(top.tests) || top.tests.length !== top.discovered) {
    return fail(stage, 'Scarp returned an unsupported test report envelope.');
  }
  if ((stage === 'list' && (top.passed !== 0 || top.failed !== 0)) ||
      (stage === 'run' && top.passed + top.failed !== top.discovered)) {
    return fail(stage, 'Scarp test report counts do not reconcile.');
  }
  return { version, rows: top.tests, passed: top.passed, failed: top.failed };
}

function checkedCase(
  value: unknown, stage: 'list' | 'run', policy: ReportPolicy, seen: Set<string>
): { readonly original: Record<string, unknown>; readonly identity: ListedCase } {
  const original = record(value);
  const identity = listedCase(original?.path, policy);
  if (!original || !identity) {
    return fail(stage, 'Scarp reported an invalid relative test path.');
  }
  const key = reportPathKey(identity.path, policy);
  if (seen.has(key)) {
    return fail(stage, 'Scarp reported duplicate or aliased test paths.');
  }
  seen.add(key);
  return { original, identity };
}

export function advertisedTestProtocol(help: string): ScarpTestCapabilities {
  const usage = /^Usage:\s*scarp test\b/m.test(help);
  const mentions = (flag: string): boolean => help.includes(flag);
  const discovery = usage && mentions('--json') && mentions('--list');
  const execution = discovery && mentions('--require-tests') && mentions('--filter');
  return { discovery, execution, v2: execution && mentions('--json=v2') };
}

export function discoveryReport(process: ProcessResult, policy: ReportPolicy): ListedCase[] {
  if (process.exitCode !== 0 || process.signal || process.stderr.trim()) {
    return fail('list', 'Scarp could not list tests. Check the configured compiler and project.');
  }
  const info = envelope(process.stdout, 'list', policy);
  const seen = new Set<string>();
  return info.rows.map(row => {
    const { original, identity } = checkedCase(row, 'list', policy, seen);
    if (original.status !== 'discovered') {
      return fail('list', 'A discovery report cannot contain execution outcomes.');
    }
    return identity;
  });
}

export function executionReport(
  process: ProcessResult, expected: readonly ListedCase[], policy: ReportPolicy
): ExecutedCase[] {
  if (!expected.length || process.signal || process.stderr.trim() ||
      (process.exitCode !== 0 && process.exitCode !== 1)) {
    return fail('run', 'Scarp did not finish with a recognized test outcome.');
  }
  const info = envelope(process.stdout, 'run', policy);
  const byKey = new Map(expected.map(item => [reportPathKey(item.path, policy), item.path]));
  const seen = new Set<string>();
  let countedPassed = 0;
  let countedFailed = 0;
  const results = info.rows.map(row => {
    const { original, identity } = checkedCase(row, 'run', policy, seen);
    const key = reportPathKey(identity.path, policy);
    if (byKey.get(key) !== identity.path) {
      return fail('run', 'Scarp ran a different test selection than the verified request.');
    }
    if (original.status === 'passed') {
      if (original.error !== undefined || original.diagnostic !== undefined ||
          original.phase !== undefined) {
        return fail('run', 'A passing test unexpectedly includes a failure report.');
      }
      countedPassed += 1;
      return { ...identity, outcome: 'passed' } as const;
    }
    if (original.status !== 'failed') {
      return fail('run', 'Scarp reported an unknown test outcome.');
    }
    countedFailed += 1;
    return { ...identity, outcome: 'failed', failure: failureFor(original, info.version, policy) } as const;
  });
  if (seen.size !== byKey.size || byKey.size !== expected.length ||
      info.passed !== countedPassed || info.failed !== countedFailed ||
      process.exitCode !== (countedFailed ? 1 : 0)) {
    return fail('run', 'Scarp test results are incomplete or disagree with the compiler exit status.');
  }
  return results;
}

export function testExecutionArgv(directory: string, version: 1 | 2, filter?: string): string[] {
  if (!directory) { return fail('selection', 'A Scarp project directory is required.'); }
  if (filter !== undefined && !validProjectTestFilter(filter)) {
    return fail('selection', 'The compiler cannot isolate this test filename.');
  }
  return [
    'test', version === 2 ? '--json=v2' : '--json', '--require-tests',
    ...(filter === undefined ? [] : ['--filter', filter]), '--', directory
  ];
}
