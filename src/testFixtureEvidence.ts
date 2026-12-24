/**
 * Read-only fixture evidence for a selected test. Byte counts, line breaks,
 * missing vs empty, and UTF-8 decoding are explicit. Never substitute a Text
 * Document's unsaved buffer for fixture bytes the compiler will read.
 */
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import { humanTestText, listedCase, type ReportPolicy } from './testExplorerProtocol';

export type FixtureKind = 'stdin' | 'stdout' | 'stderr';
export const FIXTURE_KINDS: readonly FixtureKind[] = ['stdin', 'stdout', 'stderr'];
export const FIXTURE_PREVIEW_BYTE_LIMIT = 64 * 1024;
const PREVIEW_LINE_LIMIT = 32;
const RENDERED_LINE_LIMIT = 160;
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export interface FixtureInput {
  readonly kind: FixtureKind;
  readonly relative: string;
}

export interface FixtureEvidence extends FixtureInput {
  readonly status: 'missing' | 'local-bytes' | 'invalid-utf8' | 'too-large' | 'unavailable';
  readonly detail?: string;
  readonly byteLength?: number;
  readonly sourceHash?: string;
  readonly bom?: boolean;
  readonly newline?: 'none' | 'LF' | 'CRLF' | 'CR' | 'mixed';
  readonly trailingNewline?: boolean;
  readonly lineCount?: number;
  readonly trimmedLines?: number;
  readonly preview?: readonly string[];
}

export function fixtureInputs(test: string, policy: ReportPolicy): FixtureInput[] {
  const identity = listedCase(test, policy);
  if (!identity) { throw new Error('Select an exact discovered Scarp test file.'); }
  const base = identity.path.slice(0, -'.srp'.length);
  return FIXTURE_KINDS.map(kind => ({ relative: base + '.' + kind, kind }));
}

function classifyNewlines(source: string): {
  readonly style: NonNullable<FixtureEvidence['newline']>;
  readonly breaks: readonly string[];
  readonly lastBreak: number;
} {
  const found = new Set<string>();
  const breaks: string[] = [];
  let lastBreak = -1;
  for (const match of source.matchAll(/\r\n|\r|\n/g)) {
    const token = match[0];
    found.add(token);
    breaks.push(token);
    lastBreak = (match.index ?? 0) + token.length;
  }
  if (!found.size) { return { style: 'none', breaks, lastBreak }; }
  if (found.size > 1) { return { style: 'mixed', breaks, lastBreak }; }
  return {
    style: found.has('\r\n') ? 'CRLF' : found.has('\n') ? 'LF' : 'CR',
    breaks,
    lastBreak,
  };
}

function visibleCharacter(value: string): string {
  if (value === '\t') { return '⇥'; }
  if (value === ' ') { return '·'; }
  if (value === '\ufeff') { return '\\u{FEFF}'; }
  const point = value.codePointAt(0);
  if (point === undefined) { return ''; }
  if (point < 32 || (point >= 127 && point <= 159) ||
      /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(value)) {
    return '\\u{' + point.toString(16).toUpperCase() + '}';
  }
  return value;
}

function lineWithMarker(line: string, newline?: string): string {
  const characters = Array.from(line);
  const shown = characters.slice(0, RENDERED_LINE_LIMIT).map(visibleCharacter).join('');
  const marker = newline === '\r\n' ? ' [CRLF]' : newline === '\n' ? ' [LF]' : newline === '\r' ? ' [CR]' : '';
  return shown + (characters.length > RENDERED_LINE_LIMIT ? ' […]' : '') + marker;
}

export function inspectFixtureBytes(input: FixtureInput, bytes: Uint8Array): FixtureEvidence {
  if (bytes.byteLength > FIXTURE_PREVIEW_BYTE_LIMIT) {
    return { ...input, status: 'too-large', byteLength: bytes.byteLength };
  }
  const sourceHash = createHash('sha256').update(bytes).digest('hex');
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  let source: string;
  try {
    source = UTF8_DECODER.decode(bytes);
  } catch {
    return { ...input, status: 'invalid-utf8', byteLength: bytes.byteLength, sourceHash, bom };
  }
  const modes = classifyNewlines(source);
  const allLines = source ? source.split(/\r\n|\r|\n/) : [];
  const trailingNewline = source.length > 0 && modes.lastBreak === source.length;
  if (trailingNewline) { allLines.pop(); }
  const preview = allLines.slice(0, PREVIEW_LINE_LIMIT)
    .map((line, index) => lineWithMarker(line, modes.breaks[index]));
  return {
    ...input,
    status: 'local-bytes',
    byteLength: bytes.byteLength,
    sourceHash,
    bom,
    newline: modes.style,
    trailingNewline,
    lineCount: allLines.length,
    trimmedLines: allLines.length - preview.length,
    preview,
  };
}

function kindName(kind: FixtureKind): string {
  switch (kind) {
    case 'stdin': return 'Program input';
    case 'stdout': return 'Expected standard output';
    case 'stderr': return 'Expected standard error';
  }
}

function missingMeaning(kind: FixtureKind): string {
  return kind === 'stdin'
    ? 'No sibling input fixture exists. This is not a supplied empty input file.'
    : 'No sibling expectation exists. Do not confuse this with comparing against an explicitly empty file.';
}

function showKnown(input: FixtureEvidence): string[] {
  const rows = [
    'Bytes: ' + String(input.byteLength ?? 'unknown'),
    'SHA-256: ' + (input.sourceHash ?? 'not captured'),
    'UTF-8 BOM: ' + (input.bom ? 'present' : 'not present'),
  ];
  if (input.status === 'invalid-utf8') {
    rows.push('Not strict UTF-8. No decoded preview is shown.');
    return rows;
  }
  rows.push('Line breaks: ' + (input.newline ?? 'none') +
    ' · final line break: ' + (input.trailingNewline ? 'yes' : 'no'));
  rows.push('Text lines: ' + String(input.lineCount ?? 0));
  if (!input.preview?.length) {
    rows.push('An ordinary empty file exists. This is not a missing fixture.');
    return rows;
  }
  rows.push('');
  for (const [index, line] of input.preview.entries()) {
    rows.push(String(index + 1).padStart(2, ' ') + ' | ' + line);
  }
  if (input.trimmedLines) {
    rows.push('[' + input.trimmedLines + ' additional lines not displayed]');
  }
  return rows;
}

export function fixtureReport(testPath: string, entries: readonly FixtureEvidence[], safeState: boolean): string {
  const name = humanTestText(testPath, 220) ?? 'local Scarp test';
  const rows: string[] = [
    'Scarp test fixtures · ' + name,
    '─────────────────────────────────────────────────────────────',
    'Read-only inspection of saved bytes. No Scarp program was run.',
    'Preview markers: · = ASCII space, ⇥ = tab; [LF], [CRLF], [CR] are actual line endings.',
  ];
  if (!safeState) {
    rows.push('The project or its fixtures changed. Discard this view and repeat the inspection.');
    return rows.join('\n') + '\n';
  }
  for (const entry of entries) {
    rows.push('', kindName(entry.kind) + ' · ' + (humanTestText(entry.relative, 220) ?? 'fixture'));
    switch (entry.status) {
      case 'missing':
        rows.push(missingMeaning(entry.kind));
        break;
      case 'too-large':
        rows.push('The file exceeds the local ' + FIXTURE_PREVIEW_BYTE_LIMIT + '-byte preview cap' +
          (entry.byteLength === undefined ? '.' : ' (' + entry.byteLength + ' bytes).'));
        break;
      case 'unavailable':
        rows.push(humanTestText(entry.detail, 200) ?? 'The local fixture could not be read safely.');
        break;
      case 'invalid-utf8':
      case 'local-bytes':
        rows.push(...showKnown(entry));
        break;
    }
  }
  return rows.join('\n').trimEnd() + '\n';
}
