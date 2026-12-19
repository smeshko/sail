import { expect, test } from 'bun:test';
import { type ProjectConfig, readConfig } from '../../src/engine/config';
import { type LoadedWorkflow, loadWorkflow } from '../../src/engine/load-workflow';
import {
  buildRoster,
  effortProblems,
  harnessesReached,
  memoryProblems,
  modelProblems,
  origin,
  systemProblems,
} from '../../src/engine/roster';
import { validateDocument } from '../../src/engine/schemas';
import { agent, intake, type StageDefinition, script, stage, type Workflow, z } from '../../src/sdk/index';
import * as intakes from '../../src/sdk/intakes';
import { copyFixture } from '../helpers/fixture';
import { withTempRepo } from '../helpers/temp-repo';

const permissions = { read: ['**'], write: ['$STAGE_OUT/**'], commands: ['git diff *'] };
const budget = { maxTurns: 10, maxUsd: 1, maxMinutes: 5 };
const Out = z.object({ ok: z.boolean() });

const CONFIG: ProjectConfig = {
  name: 'unit',
  sail: '*',
  adapters: {
    ticketSource: { use: 'fake' },
    codeHost: { use: 'fake' },
    harness: { use: 'fake' },
    workspace: { use: 'fake' },
  },
  models: { default: 'model-default', deep: 'model-deep' },
  budgets: {},
};

/** A loaded workflow reaching `definitions`, each shared, in a module exporting `exports`. */
function loadedOf(
  definitions: StageDefinition[],
  exports: Record<string, unknown> = { Out },
  own: LoadedWorkflow['intake'] = { definition: intakes.ticket, module: { ...intakes } },
  modules: Record<string, unknown>[] = [],
): LoadedWorkflow {
  return {
    name: 'unit',
    workflow: {} as Workflow,
    dir: '/r/.sail/workflows/unit',
    files: [],
    modules: new Map(modules.map((module, i) => [`/r/.sail/m${i}.ts`, module])),
    stages: definitions.map((definition) => ({
      definition,
      dir: `/r/.sail/stages/${definition.name}`,
      module: { ...exports, [definition.name]: definition },
    })),
    intake: own,
  };
}

/** The roster entry `buildRoster` gives the one stage `definition`. */
function entryOf(definition: StageDefinition, config = CONFIG, exports?: Record<string, unknown>) {
  return buildRoster(loadedOf([definition], exports), config, '/r').stages[definition.name];
}

test('an origin is repo: and the POSIX path below the directory holding .sail/', () => {
  expect(origin('/r', '/r/.sail/stages/tests')).toBe('repo:.sail/stages/tests');
  expect(origin('/r/pkg', '/r/pkg/.sail/workflows/w/intake.ts')).toBe('repo:.sail/workflows/w/intake.ts');
});

test('the roster of the fixture, with its last two stages as one multi-step stage, is its intake and the five stages ticket-to-pr reaches, with resolved values', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    const loaded = await loadWorkflow(sail, 'ticket-to-pr');
    const config = readConfig(sail);
    if ('refused' in loaded || 'issues' in config) throw new Error('the fixture should load');
    const roster = buildRoster(loaded, config, repo.dir);

    expect(roster.intake).toEqual({
      name: 'ticket',
      origin: 'builtin',
      output: 'TicketInput',
      produces: ['ticket.json', 'brief.md'],
    });
    expect(Object.keys(roster.stages)).toEqual(['implement', 'publish', 'self-review', 'spec', 'tests']);
    const review = { read: ['**'], write: ['$STAGE_OUT/**'], commands: ['git log *', 'git diff *'] };
    expect(roster.stages.spec).toEqual({
      kind: 'agent',
      alias: 'deep',
      origin: 'repo:.sail/workflows/ticket-to-pr/stages/spec',
      model: 'claude-opus-5-5',
      output: 'SpecOutput',
      produces: ['spec.md'],
      permissions: review,
      budget: { maxTurns: 40, maxUsd: 2, maxMinutes: 10 },
    });
    expect(roster.stages.implement).toMatchObject({
      kind: 'agent',
      origin: 'repo:.sail/stages/implement',
      model: 'claude-sonnet-5',
      output: 'ChangeSet',
      produces: ['diff.patch'],
    });
    expect(roster.stages['self-review']).toMatchObject({ model: 'claude-opus-5-5', output: 'ReviewOutput' });
    expect(roster.stages.tests).toEqual({
      kind: 'script',
      origin: 'repo:.sail/stages/tests',
      output: 'TestReport',
      produces: ['junit.xml'],
      exitCodes: { passed: [0], failed: [1] },
    });
    expect(roster.stages.publish).toEqual({
      origin: 'repo:.sail/workflows/ticket-to-pr/stages/publish',
      output: 'PrInfo',
      steps: [
        {
          step: 'describe',
          kind: 'agent',
          alias: 'default',
          model: 'claude-sonnet-5',
          output: 'PrDescription',
          produces: ['pr-body.md'],
          permissions: review,
          budget: { maxTurns: 20, maxUsd: 1, maxMinutes: 5 },
        },
        { step: 'open', kind: 'script', output: 'PrInfo' },
      ],
    });

    const header = {
      schema: 'sail.run.v1',
      runId: 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N',
      source: { kind: 'ticket', ticketKey: 'FAKE-1', via: 'cli', forced: [] },
      claim: { claimed: true, state: { type: 'started', name: 'In Progress' } },
      workflow: { name: 'ticket-to-pr', version: 1 },
      sail: { version: '0.0.0', runtime: 'bun' },
      adapters: Object.fromEntries(
        Object.keys(config.adapters).map((port) => [port, { use: 'fake', origin: 'builtin' }]),
      ),
      ...roster,
      startedAt: '2026-09-27T09:00:00.000Z',
    };
    expect(validateDocument('sail.run.v1', header)).toEqual([]);
  });
});

test('a model alias resolves through models, and an agent step without one uses default', () => {
  const deep = agent('deep', { prompt: './p.md', output: Out, model: 'deep', permissions, budget });
  const plain = agent('plain', { prompt: './p.md', output: Out, permissions, budget });
  expect(entryOf(deep)?.model).toBe('model-deep');
  expect(entryOf(plain)?.model).toBe('model-default');
});

test('an alias that models does not define is left out of the entry, never recorded as written', () => {
  const fast = agent('fast', { prompt: './p.md', output: Out, model: 'fast', permissions, budget });
  const plain = agent('plain', { prompt: './p.md', output: Out, permissions, budget });
  expect(entryOf(fast)).not.toHaveProperty('model');
  expect(entryOf(plain, { ...CONFIG, models: {} })).not.toHaveProperty('model');
});

test("an agent records its permissions as declared, network included, and leaves out what it doesn't produce", () => {
  const offline = { ...permissions, network: 'none' as const };
  const step = agent('offline', { prompt: './p.md', output: Out, permissions: offline, budget });
  expect(entryOf(step)).toEqual({
    kind: 'agent',
    alias: 'default',
    origin: 'repo:.sail/stages/offline',
    model: 'model-default',
    output: 'Out',
    permissions: offline,
    budget,
  });
});

test('an agent records the tools it lists as declared, and run.json takes them', () => {
  const listing = { ...permissions, tools: ['WebFetch', 'linear:*'] };
  const step = agent('fetcher', { prompt: './p.md', output: Out, permissions: listing, budget });
  const entry = entryOf(step);
  expect(entry).toEqual({
    kind: 'agent',
    alias: 'default',
    origin: 'repo:.sail/stages/fetcher',
    model: 'model-default',
    output: 'Out',
    permissions: listing,
    budget,
  });
  const header = {
    schema: 'sail.run.v1',
    runId: 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N',
    source: { kind: 'ticket', ticketKey: 'FAKE-1', via: 'cli', forced: [] },
    claim: { claimed: true, state: { type: 'started', name: 'In Progress' } },
    workflow: { name: 'unit', version: 1 },
    sail: { version: '0.0.0', runtime: 'bun' },
    adapters: Object.fromEntries(
      Object.keys(CONFIG.adapters).map((port) => [port, { use: 'fake', origin: 'builtin' }]),
    ),
    intake: { name: 'ticket', origin: 'builtin' },
    stages: { fetcher: entry },
    startedAt: '2026-09-27T09:00:00.000Z',
  };
  expect(validateDocument('sail.run.v1', header)).toEqual([]);
});

test('an agent records the conventions it names, an empty list included, and leaves them out when it names none', () => {
  const narrowed = agent('describe', {
    prompt: './p.md',
    output: Out,
    permissions,
    budget,
    conventions: ['CONTEXT.md'],
  });
  const none = agent('route', { prompt: './p.md', output: Out, permissions, budget, conventions: [] });
  const plain = agent('plain', { prompt: './p.md', output: Out, permissions, budget });
  expect(entryOf(narrowed)).toMatchObject({ conventions: ['CONTEXT.md'] });
  expect(entryOf(none)).toMatchObject({ conventions: [] });
  expect(entryOf(plain)).not.toHaveProperty('conventions');
  const first = agent('first', { prompt: './p.md', output: Out, permissions, budget, conventions: [] });
  const both = stage('both', { output: Out, steps: [first, plain] });
  expect(entryOf(both)?.steps?.[0]).toMatchObject({ step: 'first', conventions: [] });
  for (const entry of [entryOf(narrowed), entryOf(both)]) {
    const fake = { use: 'fake', origin: 'builtin' };
    const start = {
      seq: 1,
      ts: '2026-09-27T09:00:00.000Z',
      runId: 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N',
      type: 'run:start',
      source: { kind: 'ticket', ticketKey: 'FAKE-1', via: 'cli', forced: [] },
      workflow: { name: 'unit', version: 1 },
      roster: { intake: { name: 'ticket', origin: 'builtin' }, stages: { describe: entry } },
      adapters: { ticketSource: fake, codeHost: fake, harness: fake, workspace: fake },
    };
    expect(validateDocument('sail.event.v1', start)).toEqual([]);
    const header = {
      schema: 'sail.run.v1',
      runId: 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N',
      source: { kind: 'ticket', ticketKey: 'FAKE-1', via: 'cli', forced: [] },
      claim: { claimed: true, state: { type: 'started', name: 'In Progress' } },
      workflow: { name: 'unit', version: 1 },
      sail: { version: '0.0.0', runtime: 'bun' },
      adapters: Object.fromEntries(
        Object.keys(CONFIG.adapters).map((port) => [port, { use: 'fake', origin: 'builtin' }]),
      ),
      intake: { name: 'ticket', origin: 'builtin' },
      stages: { describe: entry },
      startedAt: '2026-09-27T09:00:00.000Z',
    };
    expect(validateDocument('sail.run.v1', header)).toEqual([]);
  }
});

test("a script's network of none records [], a list stays, and none declared is left out", () => {
  const none = script('none', { run: './r.sh', output: Out, network: 'none' });
  const hosts = script('hosts', { run: './r.sh', output: Out, network: ['api.example.com'] });
  const unset = script('unset', { run: './r.sh', output: Out });
  expect(entryOf(none)?.network).toEqual([]);
  expect(entryOf(hosts)?.network).toEqual(['api.example.com']);
  expect(entryOf(unset)).not.toHaveProperty('network');
});

test("a script's exit codes carry the defaults, and error only when declared", () => {
  const failedOnly = script('failed-only', { run: './r.sh', output: Out, exitCodes: { failed: [2] } });
  const withError = script('with-error', { run: './r.sh', output: Out, exitCodes: { error: [3] } });
  expect(entryOf(failedOnly)?.exitCodes).toEqual({ passed: [0], failed: [2] });
  expect(entryOf(withError)?.exitCodes).toEqual({ passed: [0], failed: [1], error: [3] });
});

test("a one-step stage is recorded flat, as its step, with the stage's own files too", () => {
  const lint = script('lint', { run: './r.sh', output: Out, produces: { 'lint.txt': 'file' } });
  const one = stage('one', { output: Out, produces: { 'summary.md': 'file' }, steps: [lint] });
  expect(entryOf(one)).toEqual({
    kind: 'script',
    origin: 'repo:.sail/stages/one',
    output: 'Out',
    produces: ['lint.txt', 'summary.md'],
    exitCodes: { passed: [0], failed: [1] },
  });
});

test('a multi-step stage records its steps, and its own files when it declares any', () => {
  const first = agent('first', { prompt: './p.md', output: Out, permissions, budget });
  const last = script('last', { run: './r.sh', output: Out, network: 'none' });
  const two = stage('two', { output: Out, produces: { 'report.md': 'file' }, steps: [first, last] });
  expect(entryOf(two)).toEqual({
    origin: 'repo:.sail/stages/two',
    output: 'Out',
    produces: ['report.md'],
    steps: [
      { step: 'first', kind: 'agent', alias: 'default', model: 'model-default', output: 'Out', permissions, budget },
      { step: 'last', kind: 'script', output: 'Out', network: [] },
    ],
  });
});

test('an output is named by its own module, then by any module in the graph, and left out when none exports it', () => {
  const Shared = z.object({ shared: z.string() });
  const Hidden = z.object({ hidden: z.string() });
  const shared = script('shared', { run: './r.sh', output: Shared });
  const hidden = script('hidden', { run: './r.sh', output: Hidden });
  const roster = buildRoster(loadedOf([shared, hidden], {}, undefined, [{ Other: Out }, { Shared }]), CONFIG, '/r');
  expect(roster.stages.shared?.output).toBe('Shared');
  expect(roster.stages.hidden).not.toHaveProperty('output');
});

test("a repository's intake records its origin, and its steps like a stage's", () => {
  const Input = z.object({ key: z.string() });
  const fetch = script('fetch', { run: './fetch.sh', output: Input, produces: { 'raw.json': 'file' } });
  const brief = agent('brief', { prompt: './brief.md', output: Input, permissions, budget });
  const one = intake('one', { accepts: ['ticket'], output: Input, steps: [fetch] });
  const two = intake('two', {
    accepts: ['ticket'],
    output: Input,
    produces: { 'brief.md': 'file' },
    steps: [fetch, brief],
  });

  const privately = { definition: one, path: '/r/.sail/workflows/unit/intake.ts', module: { Input, one } };
  expect(buildRoster(loadedOf([], {}, privately), CONFIG, '/r').intake).toEqual({
    name: 'one',
    kind: 'script',
    origin: 'repo:.sail/workflows/unit/intake.ts',
    output: 'Input',
    produces: ['raw.json'],
    exitCodes: { passed: [0], failed: [1] },
  });
  const shared = { definition: two, path: '/r/.sail/intakes/two', module: { Input, two } };
  expect(buildRoster(loadedOf([], {}, shared), CONFIG, '/r').intake).toEqual({
    name: 'two',
    origin: 'repo:.sail/intakes/two',
    output: 'Input',
    produces: ['brief.md'],
    steps: [
      { step: 'fetch', kind: 'script', output: 'Input', produces: ['raw.json'] },
      { step: 'brief', kind: 'agent', alias: 'default', model: 'model-default', output: 'Input', permissions, budget },
    ],
  });
});

const agentOf = (name: string, model?: string) =>
  agent(name, { prompt: './p.md', output: Out, permissions, budget, ...(model === undefined ? {} : { model }) });

const undefinedAlias = (where: string, alias: string) =>
  `${where} names the model alias '${alias}', which .sail/project.yaml's models doesn't define`;

test('modelProblems names a stage whose agent step has an alias models does not define, and is empty when every alias is defined', () => {
  expect(modelProblems(loadedOf([agentOf('fast', 'fast')]), CONFIG)).toEqual([undefinedAlias("stage 'fast'", 'fast')]);
  expect(modelProblems(loadedOf([agentOf('own', 'toString')]), CONFIG)).toEqual([
    undefinedAlias("stage 'own'", 'toString'),
  ]);
  expect(modelProblems(loadedOf([agentOf('deep', 'deep'), agentOf('plain')]), CONFIG)).toEqual([]);
  const lint = script('lint', { run: './r.sh', output: Out });
  expect(modelProblems(loadedOf([lint]), { ...CONFIG, models: {} })).toEqual([]);
});

test('an agent step with no model, under models with no default, names the missing default', () => {
  const problems = modelProblems(loadedOf([agentOf('plain')]), { ...CONFIG, models: { deep: 'model-deep' } });
  expect(problems).toEqual([
    "stage 'plain' has an agent step with no model, and .sail/project.yaml's models defines no 'default'",
  ]);
});

test('a step of a multi-step stage is named with its stage and step, and an agent step of an intake with its intake', () => {
  const lint = script('lint', { run: './r.sh', output: Out });
  const two = stage('two', { output: Out, steps: [lint, agentOf('first', 'fast')] });
  const brief = intake('brief', { accepts: ['ticket'], output: Out, steps: [agentOf('write', 'slow')] });
  const own = { definition: brief, path: '/r/.sail/workflows/unit/intake.ts', module: { Out, brief } };
  expect(modelProblems(loadedOf([two]), CONFIG)).toEqual([undefinedAlias("stage 'two' step 'first'", 'fast')]);
  expect(modelProblems(loadedOf([], {}, own), CONFIG)).toEqual([undefinedAlias("intake 'brief'", 'slow')]);
});

test('problems come with the intake first, then the stages sorted by name', () => {
  const brief = intake('brief', { accepts: ['ticket'], output: Out, steps: [agentOf('write', 'slow')] });
  const own = { definition: brief, path: '/r/.sail/workflows/unit/intake.ts', module: { Out, brief } };
  const loaded = loadedOf([agentOf('zeta', 'z'), agentOf('alpha', 'a')], { Out }, own);
  expect(modelProblems(loaded, CONFIG)).toEqual([
    undefinedAlias("intake 'brief'", 'slow'),
    undefinedAlias("stage 'alpha'", 'a'),
    undefinedAlias("stage 'zeta'", 'z'),
  ]);
});

test('an agent step records the effort it sets, one that sets none records no effort key, and run.json takes both', () => {
  const high = agent('high', { prompt: './p.md', output: Out, permissions, budget, effort: 'high' });
  const plain = agent('plain', { prompt: './p.md', output: Out, permissions, budget });
  const two = stage('two', {
    output: Out,
    steps: [agent('first', { prompt: './p.md', output: Out, permissions, budget, effort: 'max' }), plain],
  });
  const entries = { high: entryOf(high), plain: entryOf(plain), two: entryOf(two) };
  expect(entries.high).toMatchObject({ effort: 'high' });
  expect(entries.plain).not.toHaveProperty('effort');
  expect(entries.two?.steps?.map((step) => step.effort)).toEqual(['max', undefined]);
  expect(entries.two?.steps?.[1]).not.toHaveProperty('effort');
  const header = {
    schema: 'sail.run.v1',
    runId: 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N',
    source: { kind: 'ticket', ticketKey: 'FAKE-1', via: 'cli', forced: [] },
    claim: { claimed: true, state: { type: 'started', name: 'In Progress' } },
    workflow: { name: 'unit', version: 1 },
    sail: { version: '0.0.0', runtime: 'bun' },
    adapters: Object.fromEntries(
      Object.keys(CONFIG.adapters).map((port) => [port, { use: 'fake', origin: 'builtin' }]),
    ),
    intake: { name: 'ticket', origin: 'builtin' },
    stages: entries,
    startedAt: '2026-09-27T09:00:00.000Z',
  };
  expect(validateDocument('sail.run.v1', header)).toEqual([]);
  expect(
    validateDocument('sail.run.v1', { ...header, stages: { high: { ...entries.high, effort: 'huge' } } }),
  ).not.toEqual([]);
});

test('an agent step records the system file it names with its mode, append by default, and one that names none records no system key', () => {
  const opts = { prompt: './p.md', output: Out, permissions, budget };
  const plain = agent('plain', opts);
  const named = agent('named', { ...opts, system: './system.md' });
  const replaced = agent('replaced', { ...opts, system: './role.md', systemMode: 'replace' });
  const two = stage('two', {
    output: Out,
    steps: [agent('first', { ...opts, system: '../shared.md', systemMode: 'replace' }), plain],
  });
  expect(entryOf(named)).toMatchObject({ system: { path: './system.md', mode: 'append' } });
  expect(entryOf(replaced)).toMatchObject({ system: { path: './role.md', mode: 'replace' } });
  expect(entryOf(plain)).not.toHaveProperty('system');
  const steps = entryOf(two)?.steps;
  expect(steps?.[0]?.system).toEqual({ path: '../shared.md', mode: 'replace' });
  expect(steps?.[1]).not.toHaveProperty('system');
});

const LEVELS = 'low, medium, high, xhigh, max';

const effortAgent = (name: string, effort: unknown) =>
  agent(name, { prompt: './p.md', output: Out, permissions, budget, effort: effort as never });

test('effortProblems names a stage whose agent step has an effort outside the five levels, and is empty for each of them', () => {
  expect(effortProblems(loadedOf([effortAgent('plan', 'huge')]))).toEqual([
    `stage 'plan' sets effort 'huge', which is not one of ${LEVELS}`,
  ]);
  expect(effortProblems(loadedOf([effortAgent('plan', 3)]))).toEqual([
    `stage 'plan' sets effort '3', which is not one of ${LEVELS}`,
  ]);
  for (const level of ['low', 'medium', 'high', 'xhigh', 'max']) {
    expect(effortProblems(loadedOf([effortAgent('plan', level)]))).toEqual([]);
  }
  expect(effortProblems(loadedOf([agentOf('plain')]))).toEqual([]);
});

test('a bad effort on a step of a multi-step stage names the stage and the step, and on an intake step the intake', () => {
  const lint = script('lint', { run: './r.sh', output: Out });
  const two = stage('two', { output: Out, steps: [lint, effortAgent('first', 'huge')] });
  const brief = intake('brief', { accepts: ['ticket'], output: Out, steps: [effortAgent('write', 'ultra')] });
  const own = { definition: brief, path: '/r/.sail/workflows/unit/intake.ts', module: { Out, brief } };
  expect(effortProblems(loadedOf([two], { Out }, own))).toEqual([
    `intake 'brief' sets effort 'ultra', which is not one of ${LEVELS}`,
    `stage 'two' step 'first' sets effort 'huge', which is not one of ${LEVELS}`,
  ]);
});

const systemAgent = (name: string, options: { system?: unknown; systemMode?: unknown }) =>
  agent(name, { prompt: './p.md', output: Out, permissions, budget, ...(options as { system?: string }) });

test('systemProblems names the stage for each malformed system option, and is empty for system alone or with either mode', () => {
  const found = (options: Record<string, unknown>) => systemProblems(loadedOf([systemAgent('plan', options)]));
  expect(found({ system: '' })).toEqual(["stage 'plan' sets system '', which is not a non-empty path"]);
  expect(found({ system: 3 })).toEqual(["stage 'plan' sets system '3', which is not a non-empty path"]);
  expect(found({ system: '/etc/role.md' })).toEqual([
    "stage 'plan' sets system '/etc/role.md', which is absolute: name a path relative to the stage",
  ]);
  expect(found({ system: './s.md', systemMode: 'prepend' })).toEqual([
    "stage 'plan' sets systemMode 'prepend', which is not one of append, replace",
  ]);
  expect(found({ systemMode: 'replace' })).toEqual(["stage 'plan' sets systemMode 'replace' with no system"]);
  expect(found({ system: './s.md' })).toEqual([]);
  expect(found({ system: './s.md', systemMode: 'append' })).toEqual([]);
  expect(found({ system: './s.md', systemMode: 'replace' })).toEqual([]);
  expect(found({})).toEqual([]);
});

test('a bad system option on a step of a multi-step stage names the stage and the step, and on an intake step the intake', () => {
  const lint = script('lint', { run: './r.sh', output: Out });
  const two = stage('two', { output: Out, steps: [lint, systemAgent('first', { systemMode: 'replace' })] });
  const brief = intake('brief', { accepts: ['ticket'], output: Out, steps: [systemAgent('write', { system: '' })] });
  const own = { definition: brief, path: '/r/.sail/workflows/unit/intake.ts', module: { Out, brief } };
  expect(systemProblems(loadedOf([two], { Out }, own))).toEqual([
    "intake 'brief' sets system '', which is not a non-empty path",
    "stage 'two' step 'first' sets systemMode 'replace' with no system",
  ]);
});

const NAMED: ProjectConfig = {
  ...CONFIG,
  adapters: { ...CONFIG.adapters, harnesses: { second: { use: 'fake' }, third: { use: 'fake' } } },
  models: {
    default: 'model-default',
    deep: { harness: 'second', model: 'model-deep' },
    spare: { harness: 'third', model: 'model-spare' },
  },
};

test('an agent whose alias names a harness records it beside its model, and one on a string alias records none', () => {
  expect(entryOf(agentOf('deep', 'deep'), NAMED)).toMatchObject({ model: 'model-deep', harness: 'second' });
  expect(entryOf(agentOf('plain'), NAMED)).not.toHaveProperty('harness');
  expect(entryOf(agentOf('plain'), CONFIG)).not.toHaveProperty('harness');
});

test('the steps of a multi-step stage each record their own harness', () => {
  const first = agent('first', { prompt: './p.md', output: Out, permissions, budget, model: 'deep' });
  const last = agent('last', { prompt: './p.md', output: Out, permissions, budget });
  const two = stage('two', { output: Out, steps: [first, last] });
  expect(entryOf(two, NAMED)?.steps).toEqual([
    {
      step: 'first',
      kind: 'agent',
      alias: 'deep',
      model: 'model-deep',
      harness: 'second',
      output: 'Out',
      permissions,
      budget,
    },
    { step: 'last', kind: 'agent', alias: 'default', model: 'model-default', output: 'Out', permissions, budget },
  ]);
});

test('harnessesReached lists each named harness the intake and stages reach once, sorted, and none for string aliases', () => {
  const own: LoadedWorkflow['intake'] = {
    definition: intake('brief', { accepts: ['ticket'], output: Out, steps: [agentOf('brief', 'spare')] }),
    module: {},
  };
  const loaded = loadedOf([agentOf('a', 'deep'), agentOf('b', 'deep'), agentOf('c')], { Out }, own);
  expect(harnessesReached(loaded, NAMED)).toEqual(['second', 'third']);
  expect(harnessesReached(loadedOf([agentOf('c')]), NAMED)).toEqual([]);
  expect(harnessesReached(loadedOf([agentOf('a', 'deep')]), CONFIG)).toEqual([]);
});

test('harnessesReached counts the agent steps of a multi-step stage and ignores a script step', () => {
  const first = agent('first', { prompt: './p.md', output: Out, permissions, budget, model: 'spare' });
  const last = script('last', { run: './r.sh', output: Out, network: 'none' });
  expect(harnessesReached(loadedOf([stage('two', { output: Out, steps: [first, last] })]), NAMED)).toEqual(['third']);
});

const BACKED: ProjectConfig = {
  ...NAMED,
  models: {
    ...NAMED.models,
    safe: { model: 'model-safe', backups: ['model-b1', { harness: 'third', model: 'model-b2' }] },
  },
};

test('an agent whose alias has backups records them in order, and one whose alias has none records no backups key', () => {
  expect(entryOf(agentOf('a', 'safe'), BACKED)).toMatchObject({
    model: 'model-safe',
    backups: [{ model: 'model-b1' }, { model: 'model-b2', harness: 'third' }],
  });
  expect(entryOf(agentOf('a', 'deep'), BACKED)).not.toHaveProperty('backups');
  expect(entryOf(agentOf('a'), CONFIG)).not.toHaveProperty('backups');
});

test('a step of a multi-step stage records the backups of its own alias', () => {
  const first = agent('first', { prompt: './p.md', output: Out, permissions, budget, model: 'safe' });
  const last = agent('last', { prompt: './p.md', output: Out, permissions, budget });
  const steps = entryOf(stage('two', { output: Out, steps: [first, last] }), BACKED)?.steps;
  expect(steps?.[0]).toMatchObject({ backups: [{ model: 'model-b1' }, { model: 'model-b2', harness: 'third' }] });
  expect(steps?.[1]).not.toHaveProperty('backups');
});

test('harnessesReached names a harness only a backup names', () => {
  expect(harnessesReached(loadedOf([agentOf('a', 'safe')]), BACKED)).toEqual(['third']);
});

test('a step with no effort records its alias effort, its own effort wins, and a string alias records none', () => {
  const config: ProjectConfig = {
    ...CONFIG,
    models: { default: 'model-default', deep: { model: 'model-deep', effort: 'high' } },
  };
  const base = { prompt: './p.md', output: Out, permissions, budget };
  const inherits = agent('inherits', { ...base, model: 'deep' });
  const own = agent('own', { ...base, model: 'deep', effort: 'low' });
  const plain = agent('plain', base);
  const two = stage('two', { output: Out, steps: [agent('first', { ...base, model: 'deep' }), plain] });
  expect(entryOf(inherits, config)).toMatchObject({ effort: 'high' });
  expect(entryOf(own, config)).toMatchObject({ effort: 'low' });
  expect(entryOf(plain, config)).not.toHaveProperty('effort');
  expect(entryOf(two, config)?.steps?.map((step) => step.effort)).toEqual(['high', undefined]);
});

test("the roster records the price of a step's alias, in a flat entry and a step, and none for a string alias", () => {
  const price = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  const config: ProjectConfig = {
    ...CONFIG,
    models: { default: 'model-default', deep: { model: 'model-deep', price } },
  };
  const base = { prompt: './p.md', output: Out, permissions, budget };
  const two = stage('two', { output: Out, steps: [agent('first', { ...base, model: 'deep' }), agent('plain', base)] });
  expect(entryOf(agent('priced', { ...base, model: 'deep' }), config)).toMatchObject({ price });
  expect(entryOf(agent('plain', base), config)).not.toHaveProperty('price');
  expect(entryOf(two, config)?.steps?.map((step) => step.price)).toEqual([price, undefined]);
});

const memoryAgent = (name: string, memory?: unknown) =>
  agent(name, {
    prompt: './p.md',
    output: Out,
    permissions,
    budget,
    ...(memory === undefined ? {} : { memory: memory as string }),
  });

test('memoryProblems names the stage for each memory that is no lowercase name, and is empty for a good name or none', () => {
  const found = (memory?: unknown) => memoryProblems(loadedOf([memoryAgent('plan', memory)]));
  expect(found('../x')).toEqual([
    "stage 'plan' sets memory '../x', which is not a lowercase name of letters, digits and hyphens",
  ]);
  expect(found('')).toEqual([
    "stage 'plan' sets memory '', which is not a lowercase name of letters, digits and hyphens",
  ]);
  expect(found(3)).toEqual([
    "stage 'plan' sets memory '3', which is not a lowercase name of letters, digits and hyphens",
  ]);
  expect(found('Review')).toHaveLength(1);
  expect(found('review')).toEqual([]);
  expect(found('review-2')).toEqual([]);
  expect(found()).toEqual([]);
});

test('a bad memory on a step of a multi-step stage names the stage and the step, and on an intake step the intake', () => {
  const lint = script('lint', { run: './r.sh', output: Out });
  const two = stage('two', { output: Out, steps: [lint, memoryAgent('first', 'a b')] });
  const brief = intake('brief', { accepts: ['ticket'], output: Out, steps: [memoryAgent('write', '')] });
  const own = { definition: brief, path: '/r/.sail/workflows/unit/intake.ts', module: { Out, brief } };
  const why = 'which is not a lowercase name of letters, digits and hyphens';
  expect(memoryProblems(loadedOf([two], { Out }, own))).toEqual([
    `intake 'brief' sets memory '', ${why}`,
    `stage 'two' step 'first' sets memory 'a b', ${why}`,
  ]);
});

test('an agent step records the memory it names, and one that names none records no memory key', () => {
  const named = memoryAgent('named', 'review');
  const plain = memoryAgent('plain');
  const multi = stage('multi', { output: Out, steps: [memoryAgent('first', 'groom'), plain] });
  expect(entryOf(named)).toMatchObject({ memory: 'review' });
  expect(entryOf(plain)).not.toHaveProperty('memory');
  const steps = entryOf(multi)?.steps;
  expect(steps?.[0]?.memory).toBe('groom');
  expect(steps?.[1]).not.toHaveProperty('memory');
});

test('an agent step records the model alias it named, default when it named none, a script records none, and run.json takes them', () => {
  const deep = agent('deep', { prompt: './p.md', output: Out, model: 'deep', permissions, budget });
  const plain = agent('plain', { prompt: './p.md', output: Out, permissions, budget });
  const lint = script('lint', { run: './r.sh', output: Out });
  const two = stage('two', {
    output: Out,
    steps: [agent('first', { prompt: './p.md', output: Out, model: 'deep', permissions, budget }), lint],
  });
  const entries = { deep: entryOf(deep), plain: entryOf(plain), lint: entryOf(lint), two: entryOf(two) };
  expect(entries.deep).toMatchObject({ alias: 'deep', model: 'model-deep' });
  expect(entries.plain).toMatchObject({ alias: 'default', model: 'model-default' });
  expect(entries.lint).not.toHaveProperty('alias');
  expect(entries.two?.steps?.map((step) => step.alias)).toEqual(['deep', undefined]);
  expect(entries.two?.steps?.[1]).not.toHaveProperty('alias');
  const header = {
    schema: 'sail.run.v1',
    runId: 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N',
    source: { kind: 'ticket', ticketKey: 'FAKE-1', via: 'cli', forced: [] },
    claim: { claimed: true, state: { type: 'started', name: 'In Progress' } },
    workflow: { name: 'unit', version: 1 },
    sail: { version: '0.0.0', runtime: 'bun' },
    adapters: Object.fromEntries(
      Object.keys(CONFIG.adapters).map((port) => [port, { use: 'fake', origin: 'builtin' }]),
    ),
    intake: { name: 'ticket', origin: 'builtin' },
    stages: entries,
    startedAt: '2026-09-27T09:00:00.000Z',
  };
  expect(validateDocument('sail.run.v1', header)).toEqual([]);
  expect(validateDocument('sail.run.v1', { ...header, stages: { deep: { ...entries.deep, alias: '' } } })).not.toEqual(
    [],
  );
});
