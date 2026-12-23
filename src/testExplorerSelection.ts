/**
 * Build a no-surprise execution plan on an already verified project inventory.
 * The CLI filter is a literal case-sensitive substring, not an exact path.
 */
import { validProjectTestFilter } from './projectWorkflow';
import { SCARP_TEST_LIMIT, TestProtocolError, listedCase, reportPathKey, type ListedCase, type ReportPolicy } from './testExplorerProtocol';

export interface TestStep {
  readonly filter?: string;
  readonly expected: readonly ListedCase[];
}

export interface TestSelection {
  readonly projectId: string;
  readonly include?: readonly string[];
  readonly exclude?: readonly string[];
}

export interface TestPlan {
  readonly projectId: string;
  readonly inventory: readonly ListedCase[];
  readonly selected: readonly ListedCase[];
  readonly steps: readonly TestStep[];
  readonly everything: boolean;
}

export interface SelectionExplainer {
  readonly file?: string;
  readonly kind: 'root-unknown' | 'file-unknown' | 'not-isolatable' |
    'inventory-invalid' | 'selection-invalid' | 'too-many-steps';
  readonly matches?: readonly string[];
}

export class TestSelectionError extends TestProtocolError {
  constructor(readonly detail: SelectionExplainer) {
    super('selection', describeSelectionError(detail));
    this.name = 'TestSelectionError';
  }
}

function describeSelectionError(detail: SelectionExplainer): string {
  switch (detail.kind) {
    case 'root-unknown':
      return 'The selected Scarp project is no longer available.';
    case 'file-unknown':
      return 'A selected Scarp test is no longer present. Refresh Testing.';
    case 'not-isolatable':
      return 'Scarp can only filter by filename substring. Select the full related set or rename the test files.';
    case 'too-many-steps':
      return 'This precise selection needs too many individual compiler runs. Choose a smaller group.';
    case 'inventory-invalid':
      return 'The Scarp test inventory is duplicated, unsafe, or too large.';
    case 'selection-invalid':
      return 'The selected Scarp tests no longer map to an exact, visible project selection.';
  }
}

function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 1024 &&
    !/[\x00-\x1f\x7f]/.test(value);
}

function checkedInventory(items: readonly ListedCase[], policy: ReportPolicy): Map<string, ListedCase> {
  if (items.length > SCARP_TEST_LIMIT) {
    throw new TestSelectionError({ kind: 'inventory-invalid' });
  }
  const byKey = new Map<string, ListedCase>();
  for (const item of items) {
    const safe = listedCase(item.path, policy);
    if (safe?.basename !== item.basename) {
      throw new TestSelectionError({ kind: 'inventory-invalid' });
    }
    const key = reportPathKey(item.path, policy);
    if (byKey.has(key)) {
      throw new TestSelectionError({ kind: 'inventory-invalid' });
    }
    byKey.set(key, item);
  }
  return byKey;
}

function checkedRequested(
  paths: readonly string[] | undefined, inventory: ReadonlyMap<string, ListedCase>, policy: ReportPolicy
): Set<string> | undefined {
  if (paths === undefined) { return undefined; }
  if (paths.length > SCARP_TEST_LIMIT) {
    throw new TestSelectionError({ kind: 'selection-invalid' });
  }
  const marked = new Set<string>();
  for (const path of paths) {
    if (typeof path !== 'string' || inventory.get(reportPathKey(path, policy))?.path !== path) {
      throw new TestSelectionError({ kind: 'file-unknown', file: path });
    }
    marked.add(path);
  }
  return marked;
}

interface Candidate {
  readonly filter: string;
  readonly cases: readonly ListedCase[];
}

const MAX_FILTER_CANDIDATES = 2048;
const MAX_COMPILER_STEPS = 32;

/**
 * Generate exact basenames first, then bounded prefixes/suffixes and stem
 * fragments so a long Unicode filename is not automatically unselectable.
 * We do not promise to find an optimal cover or select indistinguishable names.
 */
function discoverFilters(targets: readonly ListedCase[]): Set<string> {
  const filters = new Set<string>();
  const add = (word: string): void => {
    if (filters.size < MAX_FILTER_CANDIDATES && validProjectTestFilter(word)) {
      filters.add(word);
    }
  };
  for (const item of targets) { add(item.basename); }
  for (const item of targets) {
    const chars = Array.from(item.basename);
    const lengths = new Set([1, 2, 3, 4, 8, 12, 16, 24, 32, 48, 64, 96, chars.length - 4]);
    for (const length of lengths) {
      if (length < 1 || length > chars.length) { continue; }
      add(chars.slice(0, length).join(''));
      add(chars.slice(chars.length - length).join(''));
    }
    for (const fragment of item.basename.split(/[. _-]+/u)) {
      add(fragment);
    }
  }
  return filters;
}

function candidatesFor(selected: readonly ListedCase[], inventory: readonly ListedCase[]): Candidate[] {
  const selectedPaths = new Set(selected.map(item => item.path));
  const options: Candidate[] = [];
  for (const filter of discoverFilters(selected)) {
    const matches = inventory.filter(item => item.basename.includes(filter));
    if (matches.length && matches.every(item => selectedPaths.has(item.path))) {
      options.push({ filter, cases: matches });
    }
  }
  return options.sort((left, right) => {
    if (left.cases.length !== right.cases.length) { return right.cases.length - left.cases.length; }
    // With sets tied, prefer an explicit basename to a single broad character.
    const exactLeft = left.cases.some(item => item.basename === left.filter);
    const exactRight = right.cases.some(item => item.basename === right.filter);
    if (exactLeft !== exactRight) { return Number(exactRight) - Number(exactLeft); }
    if (left.filter.length !== right.filter.length) { return right.filter.length - left.filter.length; }
    return left.filter === right.filter ? 0 : left.filter < right.filter ? -1 : 1;
  });
}

function possiblePlan(selected: readonly ListedCase[], inventory: readonly ListedCase[]): TestStep[] {
  const options = candidatesFor(selected, inventory);
  const unseen = new Set(selected.map(item => item.path));
  const steps: TestStep[] = [];
  while (unseen.size) {
    if (steps.length >= MAX_COMPILER_STEPS) {
      throw new TestSelectionError({ kind: 'too-many-steps' });
    }
    // Do not execute a test twice simply because filters overlap. An external
    // test could be non-idempotent even in a trusted workspace.
    const next = options.find(candidate => candidate.cases.every(item => unseen.has(item.path)));
    if (!next) {
      const first = selected.find(item => unseen.has(item.path));
      const name = first?.basename ?? '';
      throw new TestSelectionError({
        kind: 'not-isolatable',
        file: first?.path,
        matches: inventory.filter(item => item.basename.includes(name)).map(item => item.path),
      });
    }
    for (const item of next.cases) { unseen.delete(item.path); }
    steps.push({ filter: next.filter, expected: next.cases });
  }
  return steps;
}

export function planTestSelection(
  request: TestSelection, inventory: readonly ListedCase[], policy: ReportPolicy
): TestPlan {
  if (!validIdentifier(request.projectId)) {
    throw new TestSelectionError({ kind: 'root-unknown' });
  }
  const indexed = checkedInventory(inventory, policy);
  const include = checkedRequested(request.include, indexed, policy);
  const exclude = checkedRequested(request.exclude, indexed, policy);
  const selected = inventory.filter(item => (!include || include.has(item.path)) && !exclude?.has(item.path));
  const everything = selected.length === inventory.length && selected.length > 0;
  return {
    projectId: request.projectId,
    everything,
    inventory: [...inventory],
    selected,
    steps: everything ? [{ expected: selected }] :
      selected.length ? possiblePlan(selected, inventory) : [],
  };
}

/** Prove equivalence using the compiler's actual read-only filter result. */
export function confirmTestListing(expected: readonly ListedCase[], actual: readonly ListedCase[]): void {
  const requested = new Set(expected.map(item => item.path));
  const delivered = new Set(actual.map(item => item.path));
  if (requested.size !== expected.length || delivered.size !== actual.length ||
      expected.length !== actual.length || actual.some(item => !requested.has(item.path))) {
    throw new TestSelectionError({ kind: 'selection-invalid' });
  }
}

/** Runtime outcomes may replace status for exactly the tested selection only. */
export function testResultCoverage(
  inventory: readonly ListedCase[], selected: readonly ListedCase[], outcomePaths: ReadonlySet<string>
): { readonly finished: readonly string[]; readonly missing: readonly string[]; readonly notSelected: readonly string[] } {
  const selection = new Set(selected.map(item => item.path));
  const finished: string[] = [];
  const missing: string[] = [];
  const notSelected: string[] = [];
  for (const item of inventory) {
    if (!selection.has(item.path)) { notSelected.push(item.path); }
    else if (outcomePaths.has(item.path)) { finished.push(item.path); }
    else { missing.push(item.path); }
  }
  return { finished, missing, notSelected };
}
