/** Format task results as bounded text, not arbitrary compiler terminal markup. */
import type { ProcessResult } from './cli';
import { parseDiagnostics, type ParsedDiagnostic } from './diagnostics';
import { discoveryReport, humanTestText, safeDiagnosticPath, type ReportPolicy } from './testExplorerProtocol';
import type { ScarpTaskChoice } from './workspaceTaskRecipes';

export interface WorkspaceTaskPresentation {
  readonly lines: readonly string[];
  /** A listing without a valid inventory must not silently appear successful. */
  readonly invalidReport: boolean;
}

const MAX_DIAGNOSTICS = 24;
const MAX_INPUT_LINES = 192;
const MAX_COMPILER_TEXT = 12_000;
const MAX_MESSAGE = 520;

function plain(value: unknown, maximum = MAX_MESSAGE): string | undefined {
  return humanTestText(value, maximum);
}

function location(diagnostic: ParsedDiagnostic, policy: ReportPolicy): string | undefined {
  const file = safeDiagnosticPath(diagnostic.filename, policy);
  if (!file || !Number.isSafeInteger(diagnostic.line) || !Number.isSafeInteger(diagnostic.column) ||
      diagnostic.line < 1 || diagnostic.column < 1 || diagnostic.line > 2_000_000 ||
      diagnostic.column > 2_000_000) {
    return undefined;
  }
  return file + ':' + diagnostic.line + ':' + diagnostic.column;
}

function collected(stdout: string, stderr: string): ParsedDiagnostic[] {
  const all = [stdout, stderr];
  const result: ParsedDiagnostic[] = [];
  const seen = new Set<string>();
  for (const source of all) {
    if (!source.trim()) { continue; }
    const shorter = source.slice(0, MAX_COMPILER_TEXT * 4);
    const diagnostics = parseDiagnostics(shorter);
    // Some versions emit one JSON diagnostic per line rather than one object.
    const related = diagnostics.length ? diagnostics : shorter.split(/\r?\n/)
      .slice(0, MAX_INPUT_LINES)
      .filter(line => line.trimStart().startsWith('{'))
      .flatMap(line => parseDiagnostics(line));
    for (const item of related) {
      if (result.length >= MAX_DIAGNOSTICS) { return result; }
      const key = JSON.stringify([item.filename, item.line, item.column, item.code, item.message, item.severity]);
      if (seen.has(key)) { continue; }
      seen.add(key);
      result.push(item);
    }
  }
  return result;
}

function rawOutput(result: ProcessResult): string[] {
  return [result.stdout, result.stderr].flatMap(stream => {
    const clean = plain(stream, MAX_COMPILER_TEXT);
    return clean ? [clean] : [];
  });
}

export function presentWorkspaceTask(
  recipe: ScarpTaskChoice, result: ProcessResult, policy: ReportPolicy
): WorkspaceTaskPresentation {
  if (recipe.action === 'list-tests') {
    try {
      const items = discoveryReport(result, { ...policy, expectedVersion: 1 });
      return {
        lines: [
          items.length + ' discovered Scarp test files. No tests executed.',
          ...items.map(item => '  ' + item.path),
        ],
        invalidReport: false,
      };
    } catch {
      return {
        lines: ['The Scarp test inventory could not be verified. No test results were accepted.', ...rawOutput(result)],
        invalidReport: true,
      };
    }
  }
  if (recipe.action === 'verify') {
    const diagnostics = collected(result.stdout, result.stderr);
    if (!diagnostics.length && result.exitCode === 0 && !result.signal &&
        !result.stdout.trim() && !result.stderr.trim()) {
      return { lines: ['Scarp static verification passed. No Scarp program was run.'], invalidReport: false };
    }
    if (!diagnostics.length) { return { lines: rawOutput(result), invalidReport: false }; }
    const lines = diagnostics.map(item => {
      const prefix = item.code && /^[A-Z]\d{4}$/.test(item.code)
        ? item.severity.toUpperCase() + ' ' + item.code : item.severity.toUpperCase();
      const at = location(item, policy);
      const note = plain(item.message) ?? 'Scarp reported a diagnostic.';
      return prefix + (at ? ' · ' + at : '') + ' · ' + note;
    });
    return { lines, invalidReport: false };
  }
  // A user-confirmed test Task is deliberately separate from the extension's
  // native Testing API; do not map an unstructured console stream to test nodes.
  return { lines: rawOutput(result), invalidReport: false };
}
