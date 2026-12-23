/**
 * Small redacted archive for Scarp Testing. It stores project-relative test
 * identities and booleans, not document text, process output, env, executable
 * locations, relative fixture contents, or absolute workspace paths.
 */
import { createHash } from 'node:crypto';
import type { ProjectCompletion } from './testExplorerCoordinator';
import { SCARP_TEST_LIMIT, listedCase, reportPathKey, type ReportPolicy } from './testExplorerProtocol';

const SCHEMA = 1;
export const TEST_HISTORY_KEY = 'scarp.nativeTestHistory.v1';
const ENTRY_LIMIT = 64;
const MAX_PER_PROJECT = 12;
const ARCHIVE_MAX_AGE = 28 * 24 * 60 * 60 * 1000;
const MAX_DURATION = 24 * 60 * 60 * 1000;
const MAX_FUTURE = 60 * 60 * 1000;
const HEX = /^[a-f0-9]{64}$/u;
const VERSION = /^\d{1,8}\.\d{1,8}\.\d{1,8}(?:-[A-Za-z0-9.-]{1,55})?$/u;
const CODE = /^[A-Z]\d{4}$/u;
const PHASE = /^[a-z][a-z0-9_-]{0,31}$/u;

export type ResultMark = 'passed' | 'failed';
export type RunMode = 'project' | 'selection';

export interface RunObservation {
  readonly file: string;
  readonly result: ResultMark;
  readonly code?: string;
  readonly phase?: string;
}

export interface RunNote {
  readonly id: string;
  readonly project: string;
  readonly startedAt: number;
  readonly durationMs: number;
  readonly compiler: string;
  readonly mode: RunMode;
  readonly inventory: readonly string[];
  readonly observations: readonly RunObservation[];
  readonly sourceFingerprint?: string;
}

export interface ArchiveDocument {
  readonly schema: 1;
  readonly records: readonly RunNote[];
}

export interface HistoryValidation {
  readonly rejected: number;
  readonly expired: number;
  readonly records: readonly RunNote[];
}

export interface UsageContext {
  readonly now: number;
  readonly policy: ReportPolicy;
}

function jsonObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function exactNumber(value: unknown, maximum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maximum;
}

function validEpoch(value: unknown, context: UsageContext): value is number {
  return exactNumber(value, context.now + MAX_FUTURE);
}

function byCodePoint(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1;
}

function orderedStrings(list: readonly string[]): string[] {
  return [...list].sort(byCodePoint);
}

export function privateProjectKey(projectId: string): string {
  return createHash('sha256').update('scarp-testing-project-v1\0').update(projectId).digest('hex');
}

export function safeSnapshotFingerprint(snapshot: ReadonlyMap<string, string>): string {
  // This remains local. Include path boundaries and signatures without
  // returning individual file hashes in reports/history.
  const digest = createHash('sha256').update('scarp-test-input-v1\0');
  for (const name of orderedStrings([...snapshot.keys()])) {
    digest.update(JSON.stringify([name, snapshot.get(name) ?? ''])).update('\n');
  }
  return digest.digest('hex');
}

function noteId(note: Omit<RunNote, 'id'>): string {
  const payload = [
    note.project, note.startedAt, note.durationMs, note.compiler, note.mode,
    note.inventory, note.observations.map(item => [item.file, item.result, item.code ?? '', item.phase ?? '']),
    note.sourceFingerprint ?? '',
  ];
  return createHash('sha256').update('scarp-test-run-v1\0').update(JSON.stringify(payload)).digest('hex');
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((name, index) => b[index] === name);
}

function validatedTestPath(value: unknown, policy: ReportPolicy): string | undefined {
  return listedCase(value, policy)?.path;
}

function readPaths(value: unknown, policy: ReportPolicy): string[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > SCARP_TEST_LIMIT) {
    return undefined;
  }
  const unique = new Set<string>();
  const paths: string[] = [];
  for (const candidate of value) {
    const name = validatedTestPath(candidate, policy);
    if (!name) { return undefined; }
    const key = reportPathKey(name, policy);
    if (unique.has(key)) { return undefined; }
    unique.add(key);
    paths.push(name);
  }
  return orderedStrings(paths);
}

function readObservations(
  value: unknown, inventory: readonly string[], policy: ReportPolicy
): RunObservation[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > inventory.length) {
    return undefined;
  }
  const projectFiles = new Set(inventory);
  const sorted: RunObservation[] = [];
  const seen = new Set<string>();
  for (const candidate of value) {
    const entry = jsonObject(candidate);
    const file = validatedTestPath(entry?.file, policy);
    const result = entry?.result;
    if (!entry || !file || !projectFiles.has(file) || seen.has(file) ||
        (result !== 'passed' && result !== 'failed')) {
      return undefined;
    }
    if ((entry.code !== undefined && (typeof entry.code !== 'string' || !CODE.test(entry.code))) ||
        (entry.phase !== undefined && (typeof entry.phase !== 'string' || !PHASE.test(entry.phase))) ||
        (result === 'passed' && (entry.code !== undefined || entry.phase !== undefined))) {
      return undefined;
    }
    seen.add(file);
    sorted.push({ file, result, code: entry.code as string | undefined, phase: entry.phase as string | undefined });
  }
  sorted.sort((left, right) => byCodePoint(left.file, right.file));
  return sorted;
}

export function validateNote(value: unknown, context: UsageContext): RunNote | undefined {
  const raw = jsonObject(value);
  if (!raw || typeof raw.id !== 'string' || !HEX.test(raw.id) ||
      typeof raw.project !== 'string' || !HEX.test(raw.project) ||
      !validEpoch(raw.startedAt, context) || !exactNumber(raw.durationMs, MAX_DURATION) ||
      typeof raw.compiler !== 'string' || !VERSION.test(raw.compiler) ||
      (raw.mode !== 'project' && raw.mode !== 'selection') ||
      (raw.sourceFingerprint !== undefined &&
        (typeof raw.sourceFingerprint !== 'string' || !HEX.test(raw.sourceFingerprint)))) {
    return undefined;
  }
  const inventory = readPaths(raw.inventory, context.policy);
  if (!inventory) { return undefined; }
  const observations = readObservations(raw.observations, inventory, context.policy);
  if (!observations || (raw.mode === 'project' && inventory.length !== observations.length)) { return undefined; }
  const note = {
    project: raw.project, startedAt: raw.startedAt, durationMs: raw.durationMs,
    compiler: raw.compiler, mode: raw.mode, inventory, observations,
    sourceFingerprint: raw.sourceFingerprint as string | undefined,
  } as const;
  return noteId(note) === raw.id ? { id: raw.id, ...note } : undefined;
}

export function makeNote(
  result: ProjectCompletion, context: UsageContext, sourceFingerprint?: string
): RunNote | undefined {
  const note = {
    project: privateProjectKey(result.project.id),
    startedAt: Math.floor(result.startedAt),
    durationMs: Math.min(MAX_DURATION, Math.max(0, Math.floor(result.durationMs))),
    compiler: result.compiler,
    mode: result.plan.everything ? 'project' : 'selection',
    inventory: orderedStrings(result.plan.inventory.map(item => item.path)),
    observations: result.outcomes.map(item => ({
      file: item.path,
      result: item.outcome,
      code: item.failure?.code,
      phase: item.failure?.phase,
    })).sort((left, right) => byCodePoint(left.file, right.file)),
    sourceFingerprint,
  } as const;
  return validateNote({ id: noteId(note), ...note }, context);
}

function orderRuns(a: RunNote, b: RunNote): number {
  return a.startedAt === b.startedAt ? byCodePoint(a.id, b.id) : b.startedAt - a.startedAt;
}

function retain(rows: readonly RunNote[]): RunNote[] {
  const ids = new Set<string>();
  const projectCount = new Map<string, number>();
  const result: RunNote[] = [];
  for (const row of [...rows].sort(orderRuns)) {
    if (ids.has(row.id)) { continue; }
    const count = projectCount.get(row.project) ?? 0;
    if (count >= MAX_PER_PROJECT) { continue; }
    ids.add(row.id);
    projectCount.set(row.project, count + 1);
    result.push(row);
    if (result.length === ENTRY_LIMIT) { break; }
  }
  return result;
}

export function readArchive(raw: unknown, context: UsageContext): HistoryValidation {
  if (raw === undefined) { return { rejected: 0, expired: 0, records: [] }; }
  const loaded = jsonObject(raw);
  if (!loaded || loaded.schema !== SCHEMA || !Array.isArray(loaded.records)) {
    return { rejected: 1, expired: 0, records: [] };
  }
  const found: RunNote[] = [];
  let rejected = Math.max(0, loaded.records.length - ENTRY_LIMIT);
  let expired = 0;
  for (const row of loaded.records.slice(0, ENTRY_LIMIT) as unknown[]) {
    const accepted = validateNote(row, context);
    if (!accepted) { rejected += 1; }
    else if (context.now - accepted.startedAt > ARCHIVE_MAX_AGE) { expired += 1; }
    else { found.push(accepted); }
  }
  return { rejected, expired, records: retain(found) };
}

export interface HistoryBacking {
  get(key: string): unknown;
  set(key: string, value: ArchiveDocument | undefined): Promise<void>;
}

/**
 * Explicit opt-in private persistence. Disabling wipes this extension's saved
 * archive and keeps only new live session results in a capped in-memory list.
 */
export class ScarpTestHistory {
  private items: RunNote[] = [];
  private persistent = false;
  private revision = 0;
  private writes: Promise<void> = Promise.resolve();
  private read = false;

  constructor(
    private readonly backing: HistoryBacking,
    private readonly policy: ReportPolicy,
    private readonly now: () => number = Date.now,
    private readonly onError?: (error: unknown) => void,
  ) {}

  private context(): UsageContext {
    return { now: this.now(), policy: this.policy };
  }

  configure(persistent: boolean): void {
    if (this.read && this.persistent === persistent) { return; }
    this.read = true;
    this.persistent = persistent;
    this.revision += 1;
    if (!persistent) {
      this.items = [];
      this.persist();
      return;
    }
    const saved = readArchive(this.backing.get(TEST_HISTORY_KEY), this.context());
    this.items = retain([...this.items, ...saved.records]);
    if (saved.rejected || saved.expired) { this.persist(); }
  }

  remember(result: ProjectCompletion, sourceFingerprint?: string): RunNote | undefined {
    if (!this.read) { this.configure(false); }
    const next = makeNote(result, this.context(), sourceFingerprint);
    if (!next) { return undefined; }
    this.items = retain([next, ...this.items]);
    if (this.persistent) { this.persist(); }
    return next;
  }

  get(id: string): RunNote | undefined {
    return this.items.find(item => item.id === id);
  }

  list(projectId?: string): RunNote[] {
    const filter = projectId === undefined ? undefined : privateProjectKey(projectId);
    const existing = readArchive({ schema: SCHEMA, records: this.items }, this.context()).records;
    return existing.filter(item => filter === undefined || item.project === filter);
  }

  clear(projectId?: string): void {
    const filter = projectId === undefined ? undefined : privateProjectKey(projectId);
    this.items = filter === undefined ? [] : this.items.filter(item => item.project !== filter);
    this.revision += 1;
    this.persist();
  }

  settled(): Promise<void> { return this.writes; }

  private persist(): void {
    const revision = this.revision;
    const value: ArchiveDocument | undefined = this.persistent
      ? { schema: SCHEMA, records: [...this.items] } : undefined;
    this.writes = this.writes.then(async () => {
      // A rapid disable/clear invalidates earlier queued history writes.
      if (this.revision !== revision) { return; }
      await this.backing.set(TEST_HISTORY_KEY, value);
    }).catch(error => this.onError?.(error));
  }
}

export type ChangeClass = 'fixed' | 'regression' | 'still-failing' | 'still-passing' |
  'new-observation' | 'not-retested' | 'not-tested' | 'no-longer-discovered';

export interface TestChange {
  readonly file: string;
  readonly class: ChangeClass;
  readonly before?: RunObservation;
  readonly after?: RunObservation;
}

export interface RunComparison {
  readonly startedBefore: number;
  readonly startedAfter: number;
  readonly sameCompiler: boolean;
  readonly sameInventory: boolean;
  readonly inputMatch: 'same' | 'changed' | 'unknown';
  readonly rows: readonly TestChange[];
  readonly counts: Readonly<Record<ChangeClass, number>>;
}

export function compareRuns(before: RunNote, after: RunNote): RunComparison {
  if (before.project !== after.project) {
    throw new Error('Only results from the same Scarp project can be compared.');
  }
  const previous = new Map(before.observations.map(item => [item.file, item]));
  const current = new Map(after.observations.map(item => [item.file, item]));
  const afterFiles = new Set(after.inventory);
  const names = orderedStrings([...new Set([...before.inventory, ...after.inventory])]);
  const counts: Record<ChangeClass, number> = {
    fixed: 0, regression: 0, 'still-failing': 0, 'still-passing': 0,
    'new-observation': 0, 'not-retested': 0, 'not-tested': 0, 'no-longer-discovered': 0,
  };
  const rows: TestChange[] = [];
  for (const file of names) {
    const left = previous.get(file);
    const right = current.get(file);
    let status: ChangeClass;
    if (!afterFiles.has(file)) { status = 'no-longer-discovered'; }
    else if (!right) { status = left ? 'not-retested' : 'not-tested'; }
    else if (!left) { status = 'new-observation'; }
    else if (left.result === 'failed') { status = right.result === 'failed' ? 'still-failing' : 'fixed'; }
    else { status = right.result === 'failed' ? 'regression' : 'still-passing'; }
    counts[status] += 1;
    rows.push({ file, class: status, before: left, after: right });
  }
  const inputMatch = !before.sourceFingerprint || !after.sourceFingerprint ? 'unknown' :
    before.sourceFingerprint === after.sourceFingerprint ? 'same' : 'changed';
  return {
    startedBefore: before.startedAt,
    startedAfter: after.startedAt,
    sameCompiler: before.compiler === after.compiler,
    sameInventory: sameStringArray(before.inventory, after.inventory),
    inputMatch,
    rows,
    counts,
  };
}

/**
 * An old failure can be offered for retest only if re-discovered with the exact
 * same path in the current project. No queued command/terminal invocation.
 */
export function stillRunnableFailures(note: RunNote, inventory: readonly string[]): string[] {
  const known = new Set(inventory);
  return note.observations.filter(item => item.result === 'failed' && known.has(item.file))
    .map(item => item.file);
}
