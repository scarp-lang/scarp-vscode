/** Readable and portable views for Scarp Testing's redacted result model. */
import type { ListedCase } from './testExplorerProtocol';
import { humanTestText } from './testExplorerProtocol';
import type { DiscoveryResult, TestProjectIdentity } from './testExplorerCoordinator';
import {
  compareRuns, stillRunnableFailures, type ChangeClass, type RunComparison, type RunNote,
  type RunObservation,
} from './testExplorerHistory';
import type { TestPlan } from './testExplorerSelection';

const MAX_ROWS = 64;
const MAX_NOTES = 8;
const MAX_REPORT_CHARS = 40_000;
const RULE = '─'.repeat(61);

export interface ResultStats {
  readonly passed: number;
  readonly failed: number;
  readonly notRun: number;
  readonly durationMs: number;
  readonly groups: readonly FailureGroup[];
}

export interface FailureGroup {
  readonly category: string;
  readonly files: readonly string[];
  readonly count: number;
}

export interface WorkspaceTestRow {
  readonly label: string;
  readonly project: TestProjectIdentity;
  readonly availability: 'undiscovered' | 'stale' | 'unsaved' | 'ready' | 'no-tests';
  readonly snapshot?: DiscoveryResult;
  readonly last?: RunNote;
}

function safeLine(value: unknown, max = 120): string {
  return humanTestText(value, max)?.replace(/\s+/gu, ' ') ?? '';
}

function nameOr(value: unknown, fallback: string, max = 120): string {
  return safeLine(value, max) || fallback;
}

function testName(file: string): string {
  return nameOr(file, '(unsafe display text omitted)', 220);
}

function statusLabel(item?: RunObservation): string {
  if (!item) { return '—'; }
  if (item.result === 'passed') { return 'PASS'; }
  const info = [item.phase, item.code].filter(Boolean).join(' • ');
  return info ? 'FAIL (' + info + ')' : 'FAIL';
}

function pinLine(rows: string[], heading: string): void {
  if (rows.length) { rows.push(''); }
  rows.push(heading, RULE);
}

function dateLabel(epoch: number): string {
  if (!Number.isSafeInteger(epoch) || epoch < 0 || epoch > 8_640_000_000_000_000) { return 'unknown'; }
  return new Date(epoch).toISOString();
}

function elapsed(duration: number): string {
  if (duration < 1000) { return duration + ' ms'; }
  if (duration < 120_000) { return (duration / 1000).toFixed(2) + ' s'; }
  const minutes = Math.floor(duration / 60_000);
  const seconds = Math.floor((duration % 60_000) / 1000);
  return minutes + ' min ' + seconds + ' s';
}

function cappedReport(lines: readonly string[]): string {
  const body = lines.join('\n').trimEnd() + '\n';
  if (body.length <= MAX_REPORT_CHARS) { return body; }
  const end = body.lastIndexOf('\n', MAX_REPORT_CHARS - 200);
  return body.slice(0, Math.max(0, end)) + '\n\n[Additional report rows omitted.]\n';
}

export function summarizeRun(note: RunNote): ResultStats {
  const groups = new Map<string, string[]>();
  let passed = 0;
  let failed = 0;
  for (const item of note.observations) {
    if (item.result === 'passed') { passed += 1; continue; }
    failed += 1;
    const prefix = item.phase ?? 'unspecified phase';
    const key = prefix + (item.code ? ' / ' + item.code : '');
    const previous = groups.get(key) ?? [];
    previous.push(item.file);
    groups.set(key, previous);
  }
  const ordered = [...groups.entries()].map(([category, files]) => ({ category, files, count: files.length }));
  ordered.sort((a, b) => b.count - a.count || (a.category < b.category ? -1 : a.category === b.category ? 0 : 1));
  return { passed, failed, notRun: note.inventory.length - note.observations.length, durationMs: note.durationMs,
    groups: ordered };
}

function overview(rows: string[], note: RunNote): void {
  const stats = summarizeRun(note);
  rows.push('Compiler: Scarp ' + note.compiler);
  rows.push('UTC start: ' + dateLabel(note.startedAt));
  rows.push('Elapsed: ' + elapsed(note.durationMs) + ' for this selection (not individual tests)');
  rows.push('Scope: ' + (note.mode === 'project' ? 'complete project inventory' : 'explicit subset'));
  rows.push('Observed: ' + stats.passed + ' passed, ' + stats.failed + ' failed, ' +
    stats.notRun + ' discovered but not run');
}

export function runReport(label: string, note: RunNote): string {
  const rows: string[] = [];
  pinLine(rows, 'Scarp test run · ' + nameOr(label, 'local project'));
  overview(rows, note);
  const counts = summarizeRun(note);
  if (counts.groups.length) {
    pinLine(rows, 'Failure categories');
    for (const group of counts.groups.slice(0, MAX_ROWS)) {
      rows.push(group.count + ' · ' + group.category);
      for (const file of group.files) { rows.push('  ' + testName(file)); }
    }
  }
  pinLine(rows, 'Observed test outcomes');
  for (const observed of note.observations.slice(0, MAX_ROWS)) {
    rows.push(statusLabel(observed) + '  ' + testName(observed.file));
  }
  const executed = new Set(note.observations.map(item => item.file));
  const absent = note.inventory.filter(file => !executed.has(file));
  if (absent.length) {
    pinLine(rows, 'Discovered but not run');
    for (const file of absent.slice(0, MAX_ROWS)) { rows.push('NOT RUN  ' + testName(file)); }
  }
  pinLine(rows, 'What this report can tell you');
  rows.push('A failure category is not a diagnosis. Open the actual Testing result to see the compiler message.');
  rows.push('Test names are project-relative; this view contains no source, input, expected output, compiler streams, or absolute paths.');
  return cappedReport(rows);
}

const CHANGE_CAPTIONS: Record<ChangeClass, string> = {
  fixed: 'Failed before, passed now',
  regression: 'Passed before, failed now',
  'still-failing': 'Failed in both runs',
  'still-passing': 'Passed in both runs',
  'new-observation': 'Only tested in the newer run',
  'not-retested': 'Tested before, not re-run',
  'not-tested': 'Discovered, not observed in either run',
  'no-longer-discovered': 'Not in the newer inventory',
};
const PRIORITY: ChangeClass[] = [
  'regression', 'fixed', 'still-failing', 'not-retested', 'no-longer-discovered',
  'new-observation', 'not-tested', 'still-passing',
];

function comparisons(rows: string[], comparison: RunComparison): void {
  rows.push('Compiler versions: ' + (comparison.sameCompiler ? 'same' : 'different'));
  rows.push('Test inventory: ' + (comparison.sameInventory ? 'same identities' : 'changed'));
  const inputs = comparison.inputMatch === 'same' ? 'same captured source and fixtures' :
    comparison.inputMatch === 'changed' ? 'changed inputs; comparison is observational' :
      'no comparable input snapshot';
  rows.push('Inputs: ' + inputs);
  rows.push('Missing, unselected, and removed tests are never counted as changed outcomes.');
  for (const kind of PRIORITY) {
    if (comparison.counts[kind] === 0) { continue; }
    pinLine(rows, CHANGE_CAPTIONS[kind] + ' (' + comparison.counts[kind] + ')');
    for (const row of comparison.rows.filter(row => row.class === kind).slice(0, MAX_ROWS)) {
      rows.push(testName(row.file) + '  [' + statusLabel(row.before) + ' → ' + statusLabel(row.after) + ']');
    }
  }
}

export function comparisonReport(label: string, before: RunNote, after: RunNote): string {
  const rows: string[] = [];
  pinLine(rows, 'Compare Scarp test runs · ' + nameOr(label, 'local project'));
  rows.push('Older: ' + dateLabel(before.startedAt) + ' · Scarp ' + before.compiler);
  rows.push('Newer: ' + dateLabel(after.startedAt) + ' · Scarp ' + after.compiler);
  comparisons(rows, compareRuns(before, after));
  return cappedReport(rows);
}

function listProjectSummary(rows: string[], item: WorkspaceTestRow): void {
  const desc = nameOr(item.label, 'local project');
  const summary = item.snapshot;
  rows.push(desc + ' — ' + item.availability);
  if (summary) {
    rows.push('  ' + summary.inventory.length + ' discovered · Scarp ' +
      summary.compiler.version + ' · refreshed ' + dateLabel(summary.at));
    rows.push('  ' + (summary.protocols.execution
      ? 'Guarded execution available (schema ' + (summary.protocols.v2 ? '2' : '1') + ').'
      : 'The installed compiler can list tests but does not advertise guarded execution.'));
  }
  if (item.last) {
    const previous = summarizeRun(item.last);
    rows.push('  Most recent stored observation: ' + previous.passed + ' passed / ' + previous.failed +
      ' failed, observed ' + dateLabel(item.last.startedAt) + '.');
  }
  if (item.availability === 'unsaved') { rows.push('  Save local Scarp inputs; no automatic document saves.'); }
  else if (item.availability === 'stale') { rows.push('  Refresh before running, as project inputs have changed.'); }
  else if (item.availability === 'undiscovered') { rows.push('  Expand this project to list tests without executing them.'); }
}

export function workspaceReport(matrix: readonly WorkspaceTestRow[], capped: boolean): string {
  const rows: string[] = [];
  pinLine(rows, 'Scarp workspace test readiness');
  if (!matrix.length) {
    rows.push('No trusted local Scarp projects are available to this Testing view.');
  } else {
    rows.push(matrix.length + ' workspace projects currently listed. No tests were run for this report.');
    if (capped) { rows.push('This inventory is bounded. Open a more specific folder to inspect projects not shown.'); }
    for (const item of matrix.slice(0, 40)) {
      rows.push('');
      listProjectSummary(rows, item);
    }
  }
  pinLine(rows, 'How readiness is checked');
  rows.push('A trusted project may be discovered without running any Scarp test. A later Run validates the active compiler, exact selection, and the saved input snapshot again.');
  return cappedReport(rows);
}

export function planReport(label: string, plan: TestPlan, version: string): string {
  const rows: string[] = [];
  pinLine(rows, 'Scarp dry execution plan · ' + nameOr(label, 'local project'));
  rows.push('Scarp ' + nameOr(version, 'unknown compiler'));
  rows.push(plan.selected.length + ' selected of ' + plan.inventory.length + ' discovered.');
  rows.push('No tests were run for this plan. Scarp execution validates filters against the compiler before running.');
  for (const [index, step] of plan.steps.entries()) {
    pinLine(rows, 'Step ' + (index + 1) + (step.filter === undefined ? ' · full project' :
      ' · literal filter = ' + JSON.stringify(safeLine(step.filter, 128))));
    for (const test of step.expected.slice(0, MAX_ROWS)) { rows.push(testName(test.path)); }
  }
  return cappedReport(rows);
}

export interface ShareOptions {
  readonly includeRelativePaths: boolean;
}

export function exportRun(note: RunNote, options: ShareOptions): string {
  const counted = summarizeRun(note);
  // A report exported to clipboard has no project token, machine path,
  // environment, snapshot signatures or document bytes. Relative test names
  // are included only after the user selects the explicit variant.
  const groups = counted.groups.map(group => ({
    phaseAndCode: group.category,
    count: group.count,
    ...(options.includeRelativePaths ? { paths: group.files } : {}),
  }));
  return JSON.stringify({
    format: 'scarp-testing-summary-v1',
    compiler: note.compiler,
    startedUtc: dateLabel(note.startedAt),
    durationMs: note.durationMs,
    scope: note.mode,
    passed: counted.passed,
    failed: counted.failed,
    notRun: counted.notRun,
    groups,
    ...(options.includeRelativePaths ? { tests: note.observations } : {}),
  }, null, 2) + '\n';
}

export function retestInstructions(
  note: RunNote, current: readonly ListedCase[]
): { readonly explained: string; readonly selected: readonly string[] } {
  const known = current.map(item => item.path);
  const selected = stillRunnableFailures(note, known);
  const prior = note.observations.filter(item => item.result === 'failed').length;
  if (!prior) { return { explained: 'The stored run had no failures to repeat.', selected }; }
  if (!selected.length) {
    return { explained: 'None of the previously failing tests is still discovered with its exact path.', selected };
  }
  return {
    explained: 'Test the ' + selected.length + ' previously failing files that are still discovered.' +
      (prior > selected.length ? ' ' + (prior - selected.length) + ' old paths no longer match.' : ''),
    selected,
  };
}

export function recentNoteLines(entries: readonly RunNote[]): string[] {
  return entries.slice(0, MAX_NOTES).map(note => {
    const stats = summarizeRun(note);
    return dateLabel(note.startedAt) + ': ' + stats.passed + ' passed, ' + stats.failed + ' failed, ' +
      stats.notRun + ' not run';
  });
}
