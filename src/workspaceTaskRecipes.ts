/**
 * Minimal typed task recipes for the real Scarp CLI. These are not shell task
 * templates: a tasks.json file selects only a known operation and root label.
 */
import { projectArgv, projectTestListArgv } from './projectWorkflow';

export type ScarpTaskAction = 'verify' | 'list-tests' | 'test';

export interface ScarpTaskRecipe {
  readonly action: ScarpTaskAction;
  readonly caption: string;
  readonly intent: string;
  readonly runsPrograms: boolean;
}

const recipeTable: Record<ScarpTaskAction, ScarpTaskRecipe> = {
  verify: {
    action: 'verify',
    caption: 'Verify project',
    intent: 'Check saved project source without running its programs.',
    runsPrograms: false,
  },
  'list-tests': {
    action: 'list-tests',
    caption: 'List tests',
    intent: 'Discover ordinary project test files without running them.',
    runsPrograms: false,
  },
  test: {
    action: 'test',
    caption: 'Run project tests',
    intent: 'Run all verified project tests. This executes trusted Scarp programs.',
    runsPrograms: true,
  },
};

const ALLOWED_FIELDS = new Set(['type', 'action', 'project', '_key', 'workspaceFolder']);
const unsafe = /[\\:\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
const reserved = /^(con|aux|prn|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;

export interface ScarpTaskChoice {
  readonly type: 'scarp-workspace';
  readonly action: ScarpTaskAction;
  readonly project: string;
}

export const SCARP_TASK_RECIPES: readonly ScarpTaskRecipe[] = Object.values(recipeTable);

export function taskProjectName(value: unknown, windowsPaths: boolean): string | undefined {
  if (value === '.') { return value; }
  if (typeof value !== 'string' || Buffer.byteLength(value, 'utf8') > 512 || unsafe.test(value)) {
    return undefined;
  }
  const segments = value.split('/');
  if (segments.length > 16) { return undefined; }
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..' || Buffer.byteLength(segment, 'utf8') > 240 ||
        (windowsPaths && (reserved.test(segment) || /[ .]$/u.test(segment) || /[<>"|?*]/u.test(segment)))) {
      return undefined;
    }
  }
  return value;
}

export function taskDefinition(value: unknown, windowsPaths: boolean): ScarpTaskChoice | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) { return undefined; }
  const request = value as Record<string, unknown>;
  const project = taskProjectName(request.project, windowsPaths);
  if (request.type !== 'scarp-workspace' || !project || typeof request.action !== 'string' ||
      !Object.prototype.hasOwnProperty.call(recipeTable, request.action) ||
      Object.keys(request).some(key => !ALLOWED_FIELDS.has(key))) {
    return undefined;
  }
  return { type: 'scarp-workspace', action: request.action as ScarpTaskAction, project };
}

export function recipeFor(action: ScarpTaskAction): ScarpTaskRecipe {
  return recipeTable[action];
}

export function taskArguments(choice: ScarpTaskChoice, root: string): readonly string[] {
  if (!root) { throw new Error('A verified Scarp workspace project is required.'); }
  switch (choice.action) {
    case 'verify': return projectArgv('verify', root);
    case 'list-tests': return projectTestListArgv(root);
    // Explicit user's whole-project task. Terminal output is formatted by the
    // compiler and its status code, not interpreted as per-test Testing state.
    case 'test': return projectArgv('test', root, [], undefined, true);
  }
}

export function taskLabel(choice: ScarpTaskChoice, rootName: string): string {
  return recipeFor(choice.action).caption + ' · ' + rootName;
}

export function boundedTaskTimeout(value: unknown, runsPrograms: boolean): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) { return runsPrograms ? 90000 : 30000; }
  const requested = runsPrograms ? Math.max(30000, value) : value;
  return Math.min(runsPrograms ? 240000 : 120000, Math.max(1000, Math.round(requested)));
}

export function taskExitStatus(exit: number | null, wasCancelled: boolean): number {
  if (wasCancelled) { return 130; }
  if (exit === null || !Number.isInteger(exit) || exit < 0 || exit > 255) { return 1; }
  return exit;
}
