import { expect, test } from 'bun:test';
import type { Run, StageDefinition, z } from 'sail';
import {
  bindings,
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
    'needs-human': 'needs-human',
    respond: 'respond',
  });
  const renamed = builderSettings({ labelSuffix: 'web', labels: { factory: 'build' } }).labels;
  expect(renamed.factory).toBe('build-web');
  expect(renamed.planned).toBe('planned-web');
  expect(renamed['needs-human']).toBe('needs-human-web');
});

test("the gate is `bun run gate` by default, and only sail's own arguments are the defaults", () => {
  expect(builderSettings().gate).toBe('bun run gate');
  expect(builderSettings().defaults).toBe(true);
  expect(builderSettings({ labels: { chore: 'docs' } }).defaults).toBe(false);
  expect(builderSettings({ labelSuffix: 'web' }).defaults).toBe(false);
  expect(builderSettings({ gate: 'make check' }).defaults).toBe(false);
  expect(builderSettings({ tracker: null }).defaults).toBe(false);
  expect(builderSettings({ shipExcluded: [] }).defaults).toBe(false);
  expect(builderSettings({ conventions: 'CLAUDE.md' }).defaults).toBe(false);
  expect(builderSettings({ stages: { before: { open: [] } } }).defaults).toBe(false);
  expect(builderSettings({ base: 'main' }).defaults).toBe(false);
  expect(builderSettings({ testCommands: ['npm test *'] }).defaults).toBe(false);
  expect(builderSettings({ deny: ['scripts/deploy.sh *'] }).defaults).toBe(false);
  // sail's own values given are still the defaults.
  expect(builderSettings({ base: 'staging', testCommands: [], deny: [] }).defaults).toBe(true);
});

test('the base branch is staging and the test commands none by default, each replaced when given', () => {
  expect({ base: builderSettings().base, testCommands: builderSettings().testCommands }).toEqual({
    base: 'staging',
    testCommands: [],
  });
  const given = builderSettings({ base: 'main', testCommands: ['npm test *', 'npm run test *'] });
  expect({ base: given.base, testCommands: given.testCommands }).toEqual({
    base: 'main',
    testCommands: ['npm test *', 'npm run test *'],
  });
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

const agentStage = { kind: 'agent', name: 'implement', consumes: {} } as unknown as StageDefinition;
const scriptStage = { kind: 'script', name: 'validate', consumes: { gate: {} } } as unknown as StageDefinition;
const twoSteps = { kind: 'stage', name: 'mixed', steps: [{ kind: 'script' }, { kind: 'agent' }] } as never;
const extra = (name: string) => ({ kind: 'script', name, consumes: {} }) as unknown as StageDefinition;

test("builderRun with sail's own arguments is the run itself", () => {
  const { run } = recordingRun();
  expect(builderRun(run, builderSettings())).toBe(run);
});

test("bindings() names each value only when it is not sail's: the gate, the repository, needs-human, labels, ship paths", () => {
  expect(bindings(builderSettings())).toEqual({});
  expect(
    bindings(builderSettings({ labelSuffix: 'app', gate: 'sh test.sh', conventions: 'CLAUDE.md', tracker: null })),
  ).toEqual({
    gate: 'sh test.sh',
    repository: { gate: 'sh test.sh', conventions: 'CLAUDE.md', tracker: null },
    needsHuman: 'needs-human-app',
    labelRoles: expect.objectContaining({ factory: 'factory-app', 'needs-human': 'needs-human-app' }),
  });
  // A tracker alone is not sail's: the prompts name it, with sail's gate and conventions file.
  expect(bindings(builderSettings({ tracker: 'APP' }))).toEqual({
    repository: { gate: 'bun run gate', conventions: 'AGENTS.md', tracker: 'APP' },
  });
  const excluded = [{ path: 'db/', why: 'no change to the schema' }];
  expect(bindings(builderSettings({ shipExcluded: excluded }))).toEqual({ shipExcluded: excluded });
  // A base other than staging is bound as `baseBranch`, apart from the pull request's `base` some stages take.
  expect(bindings(builderSettings({ base: 'main' }))).toEqual({ baseBranch: 'main' });
  expect(bindings(builderSettings({ testCommands: ['npm test *'] }))).toEqual({});
  expect(bindings(builderSettings({ deny: ['scripts/deploy.sh *'] }))).toEqual({});
});

test('builderRun binds baseBranch where a stage declares it, and leaves a stage whose `base` is its own alone', async () => {
  const { run, calls } = recordingRun();
  const wrapped = builderRun(run, builderSettings({ base: 'main' }));
  const open = { kind: 'script', name: 'open', consumes: { title: {}, baseBranch: {} } } as never;
  const commits = { kind: 'script', name: 'commits', consumes: { base: {} } } as never;
  await wrapped.stage(open, { title: 't' } as never);
  await wrapped.stage(commits, { base: 'abc123' } as never);
  expect(calls).toEqual([
    [open, { title: 't', baseBranch: 'main' }],
    [commits, { base: 'abc123' }],
  ]);
});

test('builderRun allows the test commands on every agent call, after any the call allows itself, and on no script call', async () => {
  const { run, calls } = recordingRun();
  const wrapped = builderRun(run, builderSettings({ testCommands: ['npm test *', 'npm run test *'] }));
  await wrapped.stage(agentStage as never, { plan: 'p' } as never);
  await wrapped.stage(agentStage as never, { plan: 'p' } as never, { onError: 'return', allow: ['make test *'] });
  await wrapped.stage(twoSteps);
  await wrapped.stage(scriptStage as never);
  await wrapped.all([[agentStage, { plan: 'q' }]] as never);
  const allowed = ['npm test *', 'npm run test *'];
  expect(calls).toEqual([
    [agentStage, { plan: 'p' }, { allow: allowed }],
    [agentStage, { plan: 'p' }, { onError: 'return', allow: ['make test *', ...allowed] }],
    [twoSteps, {}, { allow: allowed }],
    [scriptStage],
    ['all', [[agentStage, { plan: 'q' }, { allow: allowed }]]],
  ]);
});

test('builderRun denies the denied commands on every agent call, after any the call denies itself, and on no script call', async () => {
  const { run, calls } = recordingRun();
  const wrapped = builderRun(run, builderSettings({ deny: ['*deploy.sh *'], testCommands: ['npm test *'] }));
  await wrapped.stage(agentStage as never, { plan: 'p' } as never);
  await wrapped.stage(agentStage as never, { plan: 'p' } as never, { onError: 'return', deny: ['make deploy *'] });
  await wrapped.stage(scriptStage as never);
  await wrapped.all([[agentStage, { plan: 'q' }]] as never);
  const options = { allow: ['npm test *'], deny: ['*deploy.sh *'] };
  expect(calls).toEqual([
    [agentStage, { plan: 'p' }, options],
    [agentStage, { plan: 'p' }, { onError: 'return', allow: ['npm test *'], deny: ['make deploy *', '*deploy.sh *'] }],
    [scriptStage],
    ['all', [[agentStage, { plan: 'q' }, options]]],
  ]);
  expect(builderSettings().deny).toEqual([]);
});

test('builderRun binds a value only to a stage that declares it, and never over a binding the call gives', async () => {
  const { run, calls } = recordingRun();
  const wrapped = builderRun(run, builderSettings({ labelSuffix: 'app' }));
  const handOver = { kind: 'script', name: 'hand-over', consumes: { label: {}, needsHuman: {} } } as never;
  await wrapped.stage(handOver, { label: 'factory-app' } as never);
  await wrapped.stage(handOver, { label: 'factory-app', needsHuman: 'mine' } as never);
  await wrapped.stage(extra('open') as never, { title: 't' } as never);
  expect(calls).toEqual([
    [handOver, { label: 'factory-app', needsHuman: 'needs-human-app' }],
    [handOver, { label: 'factory-app', needsHuman: 'mine' }],
    [extra('open'), { title: 't' }],
  ]);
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
