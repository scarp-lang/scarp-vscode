import test from 'node:test';
import assert from 'node:assert/strict';
import type { ProcessResult } from '../src/cli';
import { advertisedTestProtocol, discoveryReport, executionReport, listedCase,
  safeDiagnosticPath, testExecutionArgv, type ListedCase } from '../src/testExplorerProtocol';
import { confirmTestListing, planTestSelection, testResultCoverage } from '../src/testExplorerSelection';
import { ScarpTestCoordinator, type ProjectTestPorts, type TestProjectIdentity } from '../src/testExplorerCoordinator';

const paths = ['tests/foo.srp', 'tests/xfoo.srp', 'tests/sibling.srp'];
const windows = { windowsPaths: true };
const project: TestProjectIdentity = { id: 'project-1', root: 'E:/scarp/project', label: 'project' };

function result(data: object | string, exitCode = 0): ProcessResult {
  return { stdout: typeof data === 'string' ? data : JSON.stringify(data), stderr: '', exitCode, signal: null };
}

function list(filenames = paths): ProcessResult {
  return result({
    schema_version: 1, mode: 'list', discovered: filenames.length, passed: 0, failed: 0,
    tests: filenames.map(path => ({ path, status: 'discovered' })),
  });
}

function run(filenames: readonly string[], failed = '', version = 2): ProcessResult {
  return result({
    schema_version: version,
    mode: 'run',
    discovered: filenames.length,
    passed: filenames.length - (failed ? 1 : 0),
    failed: failed ? 1 : 0,
    tests: filenames.map(path => path === failed ? {
      path, status: 'failed', phase: 'compile', diagnostic: {
        schema_version: 1,
        code: 'E0010',
        message: 'Undeclared variable',
        help: 'Declare this name',
        position_base: 1,
        column_encoding: 'unicode-scalar',
        primary: { path: 'src/é.srp', start: { line: 2, column: 1 }, end: { line: 2, column: 4 } },
      }
    } : { path, status: 'passed' }),
  }, failed ? 1 : 0);
}

const inventory = discoveryReport(list(), windows);
const help = 'Usage: scarp test [--json|--json=v2] [--list] [--require-tests] [--filter SUBSTRING]';

test('filter protocol recognizes actual help and disallows accidental marketing mentions', () => {
  assert.deepEqual(advertisedTestProtocol(help), { discovery: true, execution: true, v2: true });
  assert.deepEqual(advertisedTestProtocol('Old tool supports --json=v2 --list --filter --require-tests'),
    { discovery: false, execution: false, v2: false });
  assert.deepEqual(testExecutionArgv(project.root, 2, 'xfoo.srp'),
    ['test', '--json=v2', '--require-tests', '--filter', 'xfoo.srp', '--', project.root]);
  assert.throws(() => testExecutionArgv(project.root, 2, '--help'), /isolate/);
});

test('exact relative paths never inherit Windows device names, aliases or path jumps', () => {
  for (const input of [
    'tests/../x.srp', 'tests/abc:stream.srp', 'tests/x.srp ', 'tests/.srp',
    'C:/tests/a.srp', 'tests/CON.srp', 'tests/lpt¹.srp', 'tests/loud\u202e.srp',
  ]) {
    assert.equal(listedCase(input, windows), undefined, input);
  }
  assert.ok(listedCase('tests/mañana.srp', windows));
  assert.equal(safeDiagnosticPath('src\\part.srp', windows), 'src/part.srp');
  assert.equal(safeDiagnosticPath('\\\\server\\test.srp', windows), undefined);
  assert.equal(safeDiagnosticPath('src/../../part.srp', windows), undefined);
  assert.throws(() => discoveryReport(list(['tests/A.srp', 'tests/a.srp']), windows), /aliased/);
});

test('actual diagnostics have exact Unicode coordinates only for a scoped relative file', () => {
  const outcomes = executionReport(run(paths, paths[0]), inventory, { ...windows, expectedVersion: 2 });
  assert.equal(outcomes[0].outcome, 'failed');
  assert.equal(outcomes[0].failure?.code, 'E0010');
  assert.equal(outcomes[0].failure?.at?.path, 'src/é.srp');
  assert.deepEqual(outcomes[0].failure?.at?.end, { line: 2, column: 4 });
  const forged = JSON.parse(run(paths, paths[0]).stdout);
  forged.tests[0].diagnostic.primary.path = 'C:/private.srp';
  forged.tests[0].diagnostic.primary.start = { line: 2, column: 0 };
  const safe = executionReport(result(forged, 1), inventory, windows);
  assert.equal(safe[0].failure?.message, 'Undeclared variable');
  assert.equal(safe[0].failure?.at, undefined);
});

test('execution fails closed on incomplete, misreported or replacement cases', () => {
  for (const input of [
    run(paths.slice(1)),
    run(['tests/z.srp', ...paths.slice(1)]),
    { ...run(paths, paths[0]), exitCode: 0 },
    { ...run(paths), stderr: 'unexpected out-of-envelope error' },
    result(JSON.parse(list().stdout)),
  ]) {
    assert.throws(() => executionReport(input, inventory, windows), /Scarp/);
  }
});

test('literal filter choices never broaden a selection, never repeat cases, and respect exclusions', () => {
  assert.throws(() => planTestSelection({ projectId: project.id, include: [paths[0]] }, inventory, windows),
    /only filter by filename substring/);
  const exact = planTestSelection({ projectId: project.id, include: [paths[1], paths[2]] }, inventory, windows);
  assert.deepEqual(exact.steps.flatMap(step => step.expected.map(item => item.path)).sort(),
    [paths[1], paths[2]].sort());
  assert.ok(exact.steps.every(step => step.filter && !paths[0].endsWith(step.filter)));
  const full = planTestSelection({ projectId: project.id }, inventory, windows);
  assert.equal(full.steps[0].filter, undefined);
  assert.equal(full.everything, true);
  const none = planTestSelection({ projectId: project.id, exclude: paths }, inventory, windows);
  assert.equal(none.steps.length, 0);
  assert.throws(() => confirmTestListing([inventory[0]], [inventory[1]]), /no longer map/);
  assert.deepEqual(testResultCoverage(inventory, [inventory[0]], new Set()),
    { finished: [], missing: [paths[0]], notSelected: paths.slice(1) });
});

function createPorts() {
  const commands: Array<{ kind: string; args: readonly string[] }> = [];
  const state = { epoch: 1, revision: 'one', override: false, dirty: false, eligible: true };
  const base: ProjectTestPorts = {
    windowsPaths: true,
    eligible: () => state.eligible,
    dirty: () => state.dirty,
    compiler: async () => ({ binary: 'scarp', version: '0.0.8-alpha.6', epoch: state.epoch }),
    snapshot: async () => new Map([['scarp.project', state.revision], ['tests/xfoo.srp.stdout', state.revision]]),
    process: async (_binary, args, request) => {
      commands.push({ kind: request.purpose, args });
      if (request.purpose === 'help') { return result(help); }
      const marker = args.indexOf('--filter');
      const selected = marker < 0 ? paths : paths.filter(file => file.includes(args[marker + 1]));
      if (request.purpose === 'list') {
        return list(state.override && marker >= 0 ? [paths[0]] : selected);
      }
      return run(selected, selected.includes(paths[1]) ? paths[1] : '');
    },
  };
  return { state, commands, base };
}

test('coordinator verifies every exact list first and reports complete result paths only', async () => {
  const fixture = createPorts();
  const engine = new ScarpTestCoordinator(fixture.base);
  const found = await engine.discover(project);
  assert.equal(found.inventory.length, 3);
  const starts: string[][] = [];
  const fresh = await engine.run(project, { projectId: project.id, include: paths.slice(1) }, undefined, {
    started: files => starts.push([...files]),
  });
  assert.equal(fresh.outcomes.length, 2);
  assert.equal(fresh.outcomes.find(outcome => outcome.path === paths[1])?.outcome, 'failed');
  assert.deepEqual(starts.flat().sort(), paths.slice(1).sort());
  const firstRun = fixture.commands.findIndex(event => event.kind === 'run');
  assert.ok(firstRun >= 4);
  assert.equal(fixture.commands.slice(0, firstRun).filter(event => event.kind === 'run').length, 0);
  engine.dispose();
});

test('a mismatched dry list or changed fixture never starts any Scarp test', async () => {
  const fixture = createPorts();
  const engine = new ScarpTestCoordinator(fixture.base);
  await engine.discover(project);
  fixture.state.override = true;
  await assert.rejects(engine.run(project, { projectId: project.id, include: [paths[1]] }), /no longer map/);
  assert.equal(fixture.commands.filter(event => event.kind === 'run').length, 0);
  fixture.state.override = false;
  fixture.state.revision = 'changed';
  await assert.rejects(engine.run(project, { projectId: project.id }), /changed on disk/);
  assert.equal(fixture.commands.filter(event => event.kind === 'run').length, 0);
});

test('workspace changes reject or cancel without reordering unrelated queued projects', async () => {
  const fixture = createPorts();
  const other: TestProjectIdentity = { id: 'project-2', root: 'E:/scarp/other', label: 'other' };
  let release!: () => void;
  let received!: () => void;
  const barrier = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { received = resolve; });
  const engine = new ScarpTestCoordinator({
    ...fixture.base,
    process: async (bin, args, request) => {
      if (request.project.id === project.id && request.purpose === 'help') {
        received();
        await barrier;
      }
      return fixture.base.process(bin, args, request);
    }
  });
  const first = engine.discover(project);
  await entered;
  const second = engine.discover(other);
  engine.invalidate(project.id);
  release();
  await assert.rejects(first, /changed/);
  assert.equal((await second).inventory.length, 3);
  fixture.state.dirty = true;
  await assert.rejects(engine.run(other, { projectId: other.id }), /Save/);
  assert.equal(fixture.commands.filter(event => event.kind === 'run').length, 0);
});

test('request cancellation before lane entry never probes the configured compiler', async () => {
  const fixture = createPorts();
  const engine = new ScarpTestCoordinator(fixture.base);
  const cancel = new AbortController();
  cancel.abort();
  await assert.rejects(engine.discover(project, cancel.signal), /cancelled/);
  assert.equal(fixture.commands.length, 0);
});
