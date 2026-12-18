import { expect, test } from 'bun:test';
import type { Run, StageDefinition, z } from 'sail';
import {
  builderRun,
  builderSettings,
  SAIL_BUILDER_DEFAULTS,
  workflowConventions,
} from '../../../../packages/sail-workflows/lib/builder';

test("builderSettings() with no arguments is sail's own: no suffix, AGENTS.md and no extra stages", () => {
  const settings = builderSettings();
  expect({
    labelSuffix: settings.labelSuffix,
    conventions: settings.conventions,
    stages: settings.stages,
  }).toEqual({ labelSuffix: '', conventions: 'AGENTS.md', stages: { before: {}, after: {} } });
  expect(settings.conventions).toBe(SAIL_BUILDER_DEFAULTS.conventions);
});

test('label() leaves the name alone with no suffix and joins a suffix with a dash', () => {
  expect(builderSettings().label('factory')).toBe('factory');
  expect(builderSettings({ labelSuffix: 'web' }).label('factory')).toBe('factory-web');
});

test('each argument given replaces only its own default: conventions, and one side of the extra stages', () => {
  const settings = builderSettings({ conventions: 'CLAUDE.md', stages: { after: { build: [] } } });
  expect(settings.conventions).toBe('CLAUDE.md');
  expect(settings.stages).toEqual({ before: {}, after: { build: [] } });
  expect(settings.labelSuffix).toBe('');
});

test('labels are each role by its own name by default, renamed by `labels`, and all take the suffix', () => {
  expect(builderSettings().labels).toEqual({
    factory: 'factory',
    groom: 'groom',
    chore: 'chore',
    hotfix: 'hotfix',
    'review-light': 'review-light',
    planned: 'planned',
    manual: 'manual',
    'open-questions': 'open-questions',
    groomed: 'groomed',
  });
  const renamed = builderSettings({ labelSuffix: 'web', labels: { factory: 'build' } }).labels;
  expect(renamed.factory).toBe('build-web');
  expect(renamed.planned).toBe('planned-web');
});

test("the gate is `bun run gate` by default, and only sail's own arguments are the defaults", () => {
  expect(builderSettings().gate).toBe('bun run gate');
  expect(builderSettings().defaults).toBe(true);
  expect(builderSettings({ labelSuffix: 'web', labels: { chore: 'docs' } }).defaults).toBe(true);
  expect(builderSettings({ gate: 'make check' }).defaults).toBe(false);
  expect(builderSettings({ conventions: 'CLAUDE.md' }).defaults).toBe(false);
  expect(builderSettings({ stages: { before: { open: [] } } }).defaults).toBe(false);
});

test('workflowConventions declares the conventions file only when it is not AGENTS.md', () => {
  expect(workflowConventions(builderSettings())).toEqual({});
  expect(workflowConventions(builderSettings({ conventions: 'CLAUDE.md' }))).toEqual({ conventions: ['CLAUDE.md'] });
});

/** A run that records each call it is given, and answers each with the stage's name. */
function recordingRun() {
  const calls: unknown[][] = [];
  const run = {
    input: { ticketKey: 'FAKE-1' },
    stage: async (...args: unknown[]) => {
      calls.push(args);
      return (args[0] as { name: string }).name;
    },
    all: async (group: unknown[][]) => {
      calls.push(['all', group]);
      return group.map((call) => (call[0] as { name: string }).name);
    },
    fail(reason: string): never {
      throw new Error(reason);
    },
  };
  return { run: run as unknown as Run<z.ZodType, Record<string, never>, undefined>, calls };
}

const agentStage = { kind: 'agent', name: 'implement' } as unknown as StageDefinition;
const scriptStage = { kind: 'script', name: 'validate' } as unknown as StageDefinition;
const twoSteps = { kind: 'stage', name: 'mixed', steps: [{ kind: 'script' }, { kind: 'agent' }] } as never;
const extra = (name: string) => ({ kind: 'script', name }) as unknown as StageDefinition;

test("builderRun with sail's own arguments is the run itself", () => {
  const { run } = recordingRun();
  expect(builderRun(run, builderSettings({ labelSuffix: 'web' }))).toBe(run);
});

test('builderRun calls the extra stages before and after their step, and passes the rest through', async () => {
  const { run, calls } = recordingRun();
  const wrapped = builderRun(
    run,
    builderSettings({ stages: { before: { implement: [extra('lint')] }, after: { implement: [extra('ui')] } } }),
  );
  expect(await wrapped.stage(agentStage as never, { plan: 'p' } as never)).toBe('implement' as never);
  expect(await wrapped.stage(scriptStage as never)).toBe('validate' as never);
  expect(wrapped.input).toEqual({ ticketKey: 'FAKE-1' });
  expect(() => wrapped.fail('no')).toThrow('no');
  expect(calls).toEqual([[extra('lint')], [agentStage, { plan: 'p' }], [extra('ui')], [scriptStage]]);
});

test('builderRun names the conventions file on an agent call, and binds the gate on a validate call', async () => {
  const { run, calls } = recordingRun();
  const wrapped = builderRun(run, builderSettings({ conventions: 'CLAUDE.md', gate: 'make check' }));
  await wrapped.stage(agentStage as never, { plan: 'p' } as never, { onError: 'return' });
  await wrapped.stage(twoSteps);
  await wrapped.stage(scriptStage as never);
  await wrapped.stage(extra('open') as never, { title: 't' } as never);
  expect(calls).toEqual([
    [agentStage, { plan: 'p' }, { onError: 'return', conventions: ['CLAUDE.md'] }],
    [twoSteps, {}, { conventions: ['CLAUDE.md'] }],
    [scriptStage, { gate: 'make check' }],
    [extra('open'), { title: 't' }],
  ]);
});

test('builderRun adjusts every call of a group and runs their extra stages around the group', async () => {
  const { run, calls } = recordingRun();
  const wrapped = builderRun(
    run,
    builderSettings({ gate: 'make check', stages: { after: { validate: [extra('report-gate')] } } }),
  );
  const results = await wrapped.all([
    [scriptStage],
    [extra('leak-check'), { base: 'b' }, { onError: 'return' }],
  ] as never);
  expect(results).toEqual(['validate', 'leak-check'] as never);
  expect(calls).toEqual([
    [
      'all',
      [
        [scriptStage, { gate: 'make check' }],
        [extra('leak-check'), { base: 'b' }, { onError: 'return' }],
      ],
    ],
    [extra('report-gate')],
  ]);
});
