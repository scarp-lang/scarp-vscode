# Native Scarp Testing workbench

This workbench complements the existing Scarp project commands. It uses VS
Code’s Testing view for discovery and run results, the editor for fixture
inspection, and VS Code Tasks for reproducible project checks. It does not
load an online compiler or send test output anywhere.

## Start with a project

1. Open a local folder that contains a lowercase `scarp.project` or legacy
   `Scarp.project` manifest.
2. Trust the workspace only if you trust the source and the configured compiler.
3. From the Command Palette, choose **Scarp: Open Native Test Explorer**.
4. Expand your project. Scarp lists immediate `tests/*.srp` files without
   running them.
5. Save the source and fixture documents you want to test, and choose Run
   for the project or a supported set of test files.

Root manifests and nested projects are separate entries. With multiple
workspace folders, the deepest explicitly open folder owns its project.
A project outside the open local folders is not automatically enrolled.

Past results can be displayed independently from current discovery. If the
source, manifest, fixtures, or compiler selection changed, refresh before
running. The workbench never saves a dirty editor buffer for you.

## Exact filters and test failures

The compiler’s `--filter` is a case-sensitive filename substring, not a glob
or exact pathname. If two files such as `foo.srp` and `xfoo.srp` share every
substring that identifies the first one, choosing only `foo.srp` cannot
safely run that file alone. Select both, run the complete project explicitly,
or rename the tests to give them distinguishable names.

Use **Scarp: Preview Exact Test Selection** to see the read-only verified
plan. A plan isn't a prior permission to run. On Run, the extension rechecks
discovered paths and selected filters, and refuses any mismatch before it
runs the first test.

Testing uses the official compiler’s advertised capabilities rather than
assuming a particular prerelease version. Structured test reports with schema
v2 show failure phase, compiler code, and a local source position when the
path and coordinates can be proven valid. Supported older schema v1 reports
show the compiler’s plain failure message. A compiler that does not advertise
guarded execution might still list tests; the existing CLI commands remain
available.

A process error, wrong report path, incomplete result, or unexpected compiler
exit status is not a failed assertion or passing test result. A run that
becomes stale is not presented as current evidence.

## Fixture bytes

For `tests/parse.srp`, the optional sibling files are:

| File | Meaning |
| --- | --- |
| `tests/parse.stdin` | Exact bytes delivered as test input |
| `tests/parse.stdout` | Exact expected standard output |
| `tests/parse.stderr` | Exact expected standard error |

**Scarp: Inspect Saved Test Fixtures** distinguishes absent from empty,
shows byte counts and newline kind, and marks spaces and tabs in the local
read-only preview. For example, a file ending in LF is not equal to one with
no final newline.

**Scarp: Open or Create a Test Fixture** opens an ordinary existing fixture or
offers to create a missing empty sibling. A new empty expectation requires
zero output bytes. Creation requires confirmation and refuses to overwrite an
existing file. Neither command runs a test or automatically changes the
original Scarp test source.

## Report and compare actual runs

**Scarp: Show Local Test Run History** opens a recorded outcome, compares two
runs of the same project, or offers to re-run previously failing tests
against current discovery. Selecting an old result alone never runs code.
A test not executed this time is listed as **not re-run**, not fixed.

History is session-only by default. Enable **Scarp › Testing: Persist
History** in user settings to keep a bounded workspace-local archive over
a reload. Workspace settings cannot enable this preference. The history
keeps relative test identities and result categories, not source, fixture
contents, compiler streams, or absolute paths. Clear it with **Scarp: Clear
Local Test Run History**. Clipboard summaries omit test filenames by default;
there is a separate explicit option to include relative names.

**Scarp: Inspect Workspace Test Readiness** shows discovered, stale, unsaved,
and empty projects without running their tests. It distinguishes compiler
availability and discovery from successful test execution.

## Workspace task recipes

Choose **Scarp: Open Workspace Tasks** or use the normal VS Code task picker.
The supported actions are **Verify project**, **List tests**, and **Run
project tests**. Running tests requires explicit confirmation even if a task
was selected through workspace configuration.

A task declaration names an action and a discovered folder within its own
workspace root. It cannot supply a shell, a compiler executable, environment
variables, or arbitrary command arguments:

```json
{
  "version": "2.0.0",
  "tasks": [
    {
      "label": "Verify this Scarp project",
      "type": "scarp-workspace",
      "action": "verify",
      "project": "."
    }
  ]
}
```

VS Code Testing and Scarp workspace Tasks share a local compiler lane. If a
task is already active, wait or cancel it before starting another. Test
failures shown in a task terminal are independent from structured per-file
results reported by native Testing.
