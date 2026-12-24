import test from 'node:test';
import assert from 'node:assert/strict';
import type { ProjectCompletion } from '../src/testExplorerCoordinator';
import {
  ScarpTestHistory, compareRuns, makeNote, readArchive, privateProjectKey,
  safeSnapshotFingerprint, type ArchiveDocument, type UsageContext,
} from '../src/testExplorerHistory';
import { exportRun, runReport, comparisonReport, retestInstructions, summarizeRun } from '../src/testExplorerReport';
import { fixtureInputs, inspectFixtureBytes, fixtureReport } from '../src/testFixtureEvidence';
import { boundedTaskTimeout, taskArguments, taskDefinition, taskExitStatus, taskProjectName } from '../src/workspaceTaskRecipes';

const project = { id: 'file:///E:/personal/private-repo', root: 'E:/personal/private-repo', label: 'demo' };
const all = ['tests/first.srp', 'tests/second.srp', 'tests/third.srp'].map(path => ({
  path, basename: path.slice(6),
}));
const context: UsageContext = { now: Date.UTC(2026, 11, 23), policy: { windowsPaths: true } };

function result(failed: string[], tested: string[], offset = 0): ProjectCompletion {
  const selected = all.filter(item => tested.includes(item.path));
  return {
    project,
    compiler: '0.0.8-alpha.6',
    plan: { projectId: project.id, inventory: all, selected, steps: [{ expected: selected }],
      everything: selected.length === all.length },
    outcomes: selected.map(item => failed.includes(item.path)
      ? { ...item, outcome: 'failed', failure: {
          message: 'private: E:/personal output captured by compiler',
          code: 'E0001', phase: 'compile',
        } }
      : { ...item, outcome: 'passed' }),
    startedAt: context.now + offset,
    durationMs: 120,
    coverage: { finished: tested, missing: [], notSelected: all.filter(item =>
      !tested.includes(item.path)).map(item => item.path) },
  };
}

test('closed result note stores only whitelisted paths and categories, never the actual output', () => {
  const note = makeNote(result([all[0].path], all.map(test => test.path)), context);
  assert.ok(note);
  assert.equal(note.project, privateProjectKey(project.id));
  assert.equal(note.observations[0].code, 'E0001');
  assert.equal(note.observations[0].result, 'failed');
  assert.equal(JSON.stringify(note).includes('E:/personal'), false);
  assert.equal(JSON.stringify(note).includes('captured by compiler'), false);
  const share = exportRun(note, { includeRelativePaths: false });
  assert.equal(share.includes('tests/'), false);
  assert.equal(share.includes(note.project), false);
  assert.match(exportRun(note, { includeRelativePaths: true }), /tests\/first\.srp/);
});

test('forged IDs, changed results, partial whole-project notes and timestamps fail closed', () => {
  const note = makeNote(result([], all.map(test => test.path)), context);
  assert.ok(note);
  const changed = { ...note, observations: [{ ...note.observations[0], result: 'failed' }, ...note.observations.slice(1)] };
  const removed = { ...note, observations: note.observations.slice(1) };
  assert.equal(readArchive({ schema: 1, records: [changed, removed, { ...note, id: 'a'.repeat(64) }] }, context).rejected, 3);
  assert.equal(readArchive({ schema: 2, records: [note] }, context).rejected, 1);
  assert.equal(readArchive({ schema: 1, records: [{ ...note, startedAt: context.now + 100000000 }] }, context).rejected, 1);
});

test('comparison labels unrun and missing results instead of silently reporting fixes', () => {
  const old = makeNote(result([all[0].path, all[2].path], all.map(test => test.path)), context);
  const next = makeNote(result([all[1].path], [all[1].path, all[2].path], 1000), context);
  assert.ok(old);
  assert.ok(next);
  const compared = compareRuns(old, next);
  assert.equal(compared.counts.fixed, 1);
  assert.equal(compared.counts.regression, 1);
  assert.equal(compared.counts['not-retested'], 1);
  assert.equal(compared.inputMatch, 'unknown');
  const report = comparisonReport('demo', old, next);
  assert.match(report, /Tested before, not re-run \(1\)/);
  assert.match(runReport('demo', next), /NOT RUN  tests\/first\.srp/);
  assert.equal(summarizeRun(next).notRun, 1);
  assert.deepEqual(retestInstructions(old, [all[1], all[2]]).selected, [all[2].path]);
  const other = { ...next, project: 'd'.repeat(64) };
  assert.throws(() => compareRuns(old, other), /same Scarp project/);
});

test('local history remains session-only by default and disabling persistence clears storage', async () => {
  let saved: ArchiveDocument | undefined;
  const savedCount = (): number | undefined => saved?.records.length;
  const store = new ScarpTestHistory({ get: () => saved, set: async (_key, value) => { saved = value; } },
    context.policy, () => context.now);
  const observed = result([], all.map(test => test.path));
  store.configure(false);
  store.remember(observed);
  await store.settled();
  assert.equal(store.list(project.id).length, 1);
  assert.equal(saved, undefined);
  store.configure(true);
  store.remember(observed);
  await store.settled();
  assert.equal(savedCount(), 1);
  store.configure(false);
  await store.settled();
  assert.equal(saved, undefined);
  assert.equal(store.list().length, 0);
});

test('test input fingerprint is independent of enumeration order and sensitive to changed fixtures', () => {
  const a = safeSnapshotFingerprint(new Map([['b.srp', 'one'], ['tests/a.stdout', 'two']]));
  const b = safeSnapshotFingerprint(new Map([['tests/a.stdout', 'two'], ['b.srp', 'one']]));
  const c = safeSnapshotFingerprint(new Map([['tests/a.stdout', 'other'], ['b.srp', 'one']]));
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(a.includes('a.stdout'), false);
});

test('fixture inspection preserves CRLF/LF distinctions, BOM, spacing, and exact empty meaning', () => {
  const [, fixture] = fixtureInputs('tests/unicodé.srp', context.policy);
  assert.equal(fixture.relative, 'tests/unicodé.stdout');
  const raw = Buffer.from('\ufeffa \r\n\tb\n');
  const checked = inspectFixtureBytes(fixture, raw);
  assert.equal(checked.status, 'local-bytes');
  assert.equal(checked.byteLength, raw.length);
  assert.equal(checked.bom, true);
  assert.equal(checked.newline, 'mixed');
  assert.equal(checked.trailingNewline, true);
  assert.equal(checked.lineCount, 2);
  assert.match(checked.preview?.[0] ?? '', /FEFF.*a·.*CRLF/);
  assert.match(checked.preview?.[1] ?? '', /⇥b.*LF/);
  assert.equal(inspectFixtureBytes(fixture, new Uint8Array([0xc0, 0x80])).status, 'invalid-utf8');
  assert.match(fixtureReport('tests/unicodé.srp', [inspectFixtureBytes(fixture, new Uint8Array())], true),
    /ordinary empty file/);
  assert.match(fixtureReport('tests/unicodé.srp', [{ ...fixture, status: 'missing' }], true),
    /No sibling expectation/);
  assert.match(fixtureReport('tests/unicodé.srp', [checked], false), /Discard this view/);
});

test('task recipes are fixed, scoped and reject command/shell/env and relative escapes', () => {
  const choose = taskDefinition({ type: 'scarp-workspace', action: 'test', project: 'samples/lab' }, true);
  assert.ok(choose);
  assert.deepEqual(taskArguments(choose, project.root), ['test', '--require-tests', '--', project.root]);
  for (const extra of [
    { args: ['--help'] },
    { command: 'other' },
    { shell: 'other' },
    { action: 'constructor' },
    { project: '../other' },
    { project: 'C:/other' },
    { project: 'ready/AUX' },
  ]) {
    assert.equal(taskDefinition({ type: 'scarp-workspace', action: 'test', project: '.', ...extra }, true), undefined);
  }
  assert.equal(taskProjectName('.', true), '.');
  assert.equal(taskProjectName('scarp labs/one', true), 'scarp labs/one');
  assert.equal(boundedTaskTimeout(Infinity, true), 90000);
  assert.equal(boundedTaskTimeout(-1, false), 1000);
  assert.equal(taskExitStatus(0, true), 130);
  assert.equal(taskExitStatus(null, false), 1);
});
