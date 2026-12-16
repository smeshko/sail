// A fake run of a loop that resumes its stage's session (ADW-605): the three passes of `work` share one session when the
// loop, the step and the harness all allow it, and each is fresh when any does not, after a resume of the run, after a
// pass that did not end done, and for a try the harness fails before any turn.
import { expect, test } from 'bun:test';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTINS } from '../../src/adapters/index';
import { type RunEnd, resumeWorkflow, runWorkflow } from '../../src/engine/runtime';
import { validateRunDir } from '../../src/engine/schemas';
import { readEvents } from '../../src/events/consumers/ndjson';
import type { SailEvent } from '../../src/events/types';
import type { Builtins } from '../../src/ports/adapter';
import type { Harness, HarnessRequest } from '../../src/ports/harness';
import { fakeAdapters } from '../helpers/adapters';
import { copyFixture, edit, write } from '../helpers/fixture';
import { runCaptured } from '../helpers/run-captured';
import { withTempRepo } from '../helpers/temp-repo';

const FRESH_WRITE = { cacheWriteTokens: 9000, costUsd: 0.5 };
const RESUMED = { cacheReadTokens: 9000, cacheWriteTokens: 200, costUsd: 0.05 };
const answer = (ok: boolean) => ({
  outcome: 'done',
  output: { ok },
  usage: FRESH_WRITE,
  resumedUsage: RESUMED,
});

const WORKFLOW = (resume: string) => `import { workflow } from 'sail';
import { ticket } from 'sail/intakes';
import { Out, work } from './stages/work/stage';

export default workflow('passes', { intake: ticket, version: 1 }, async (run) => {
  for (const iteration of run.loop('work', { max: 3, feedback: Out${resume} })) {
    const r = await run.stage(work, { feedback: iteration.previous });
    if (r.outcome !== 'done') return run.fail('work ended ' + r.outcome);
    if (r.output.ok) break;
    iteration.fail(r.output);
  }
});
`;

const STAGE = (resumePrompt: string) => `import { agent, value, z } from 'sail';

export const Out = z.object({ ok: z.boolean() });

export const work = agent('work', {
  prompt: './prompt.md',${resumePrompt}
  consumes: { feedback: value(Out).optional() },
  output: Out,
  model: 'deep',
  permissions: { read: ['**'], write: ['$STAGE_OUT/**'], commands: [] },
  budget: { maxTurns: 5, maxUsd: 2, maxMinutes: 5 },
});
`;

interface Options {
  loopResume?: boolean;
  resumePrompt?: boolean;
  script?: unknown[];
}

/** The fixture with a workflow `passes` added, whose scripted answers are `work#1`, `work#2` fail and `work#3` pass. */
function demo(repoDir: string, options: Options = {}): void {
  const { loopResume = true, resumePrompt = true, script = [answer(false), answer(false), answer(true)] } = options;
  const sail = copyFixture(repoDir);
  write(sail, 'workflows/passes/workflow.ts', WORKFLOW(loopResume ? ', resume: true' : ''));
  write(sail, 'workflows/passes/stages/work/stage.ts', STAGE(resumePrompt ? "\n  resumePrompt: './resume.md'," : ''));
  write(sail, 'workflows/passes/stages/work/prompt.md', 'Do the work.\n');
  write(sail, 'workflows/passes/stages/work/resume.md', 'Pass again: fix what failed.\n');
  const harness = Object.fromEntries(script.map((one, index) => [`work#${index + 1}`, [one]]));
  writeFileSync(join(sail, 'fake', 'harness.json'), JSON.stringify(harness));
  edit(sail, 'project.yaml', 'harness: { use: fake }', 'harness: { use: spy }');
}

/** The built-ins plus a `spy` harness: the fake, with `resume` as asked, noting the sessions it was told to forget. */
function spyBuiltins(forgotten: string[], resume = true, requests: HarnessRequest[] = []): Builtins {
  const fake = BUILTINS.fake?.harness;
  if (fake === undefined) throw new Error('no fake harness');
  return {
    ...BUILTINS,
    spy: {
      harness: {
        async create(options, context): Promise<Harness> {
          const inner = await fake.create(options, context);
          return {
            name: 'spy',
            capabilities: () => ({ ...inner.capabilities(), permissions: true, resume }),
            run: (request) => {
              requests.push(request);
              return inner.run(request);
            },
            forget: async ({ sessionId }) => {
              forgotten.push(sessionId);
            },
          };
        },
      },
    },
  };
}

async function started(cwd: string, forgotten: string[], more: { until?: string; resume?: boolean } = {}) {
  const adapters = await fakeAdapters(cwd, {}, { builtins: spyBuiltins(forgotten, more.resume ?? true) });
  const end = await runWorkflow({
    cwd,
    adapters,
    workflow: 'passes',
    ticket: 'FAKE-1',
    ...(more.until === undefined ? {} : { until: more.until }),
  });
  if ('refused' in end) throw new Error(`refused: ${end.refused}`);
  return end;
}

const eventsOf = (end: RunEnd): SailEvent[] => readEvents(end.dir);
const sessionIds = (events: SailEvent[]) =>
  events.flatMap((event) => (event.type === 'harness:session_start' ? [[event.key, event.sessionId]] : []));
const resumes = (events: SailEvent[]) =>
  events.flatMap((event) => (event.type === 'prompt:rendered' ? [[event.key, event.resumes ?? null]] : []));

test('a three-pass loop with resume, a resumePrompt and a harness that resumes runs in one session, resumes the previous pass, and costs the sum of the passes', async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir);
    const forgotten: string[] = [];
    const end = await started(repo.dir, forgotten);
    const events = eventsOf(end);
    expect(end.status).toBe('completed');
    expect(sessionIds(events)).toEqual([
      ['work#1', 'fake-session-work-1'],
      ['work#2', 'fake-session-work-1'],
      ['work#3', 'fake-session-work-1'],
    ]);
    expect(resumes(events)).toEqual([
      ['work#1', null],
      ['work#2', 'work#1'],
      ['work#3', 'work#2'],
    ]);
    const cost = events.flatMap((event) => (event.type === 'harness:session_end' ? [event.usage.costUsd] : []));
    expect(cost.reduce((sum, each) => sum + each, 0)).toBeCloseTo(0.6, 6);
    const second = events.find((event) => event.type === 'usage:update' && event.key === 'work#2');
    expect(second).toMatchObject({ tokens: { cacheRead: 9000, cacheWrite: 200 } });
    const prompt = readFileSync(join(end.dir, '01-work', 'call-2', 'prompt.md'), 'utf8');
    expect(prompt).toContain('Pass again: fix what failed.');
    expect(prompt).not.toContain('Do the work.');
    expect(readFileSync(join(end.dir, '01-work', 'call-1', 'prompt.md'), 'utf8')).toContain('Do the work.');
    // The one session is forgotten once, at the run's end.
    expect(forgotten).toEqual(['fake-session-work-1']);
    expect(validateRunDir(end.dir).issues).toEqual([]);
  });
});

test.each([
  ['a loop without resume', { loopResume: false }, true],
  ['a step without a resumePrompt', { resumePrompt: false }, true],
  ['a harness without the resume capability', {}, false],
])('%s starts a fresh session each pass, with no resumes', async (_, options, capable) => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, options);
    const forgotten: string[] = [];
    const end = await started(repo.dir, forgotten, { resume: capable });
    const events = eventsOf(end);
    expect(sessionIds(events)).toEqual([
      ['work#1', 'fake-session-work-1'],
      ['work#2', 'fake-session-work-2'],
      ['work#3', 'fake-session-work-3'],
    ]);
    expect(resumes(events).map(([, resumed]) => resumed)).toEqual([null, null, null]);
    expect(forgotten).toEqual([]);
    const writes = events.flatMap((event) => (event.type === 'usage:update' ? [event.tokens.cacheWrite] : []));
    expect(writes).toEqual([9000, 9000, 9000]);
  });
});

test('a run interrupted after its first pass and continued with resumeWorkflow starts its second pass in a new session', async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir);
    const forgotten: string[] = [];
    const first = await started(repo.dir, forgotten, { until: 'work' });
    expect(first.status).toBe('suspended');
    // The suspended run's kept session is forgotten with it.
    expect(forgotten).toEqual(['fake-session-work-1']);
    const adapters = await fakeAdapters(repo.dir, {}, { builtins: spyBuiltins(forgotten) });
    const end = await resumeWorkflow({ cwd: repo.dir, runId: first.runId, adapters });
    if ('refused' in end) throw new Error(end.refused);
    const events = eventsOf(end);
    expect(sessionIds(events)).toEqual([
      ['work#1', 'fake-session-work-1'],
      ['work#2', 'fake-session-work-2'],
      ['work#3', 'fake-session-work-2'],
    ]);
    expect(resumes(events)).toEqual([
      ['work#1', null],
      ['work#2', null],
      ['work#3', 'work#2'],
    ]);
  });
});

test('a pass whose earlier call ended blocked starts fresh', async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, {
      script: [answer(false), { outcome: 'blocked', reason: 'stuck' }, answer(true)],
    });
    // The loop fails the run on a blocked call, so the third pass is never asked for.
    const forgotten: string[] = [];
    const end = await started(repo.dir, forgotten);
    expect(end.status).toBe('failed');
    expect(resumes(eventsOf(end))).toEqual([
      ['work#1', null],
      ['work#2', 'work#1'],
    ]);
    // work#1's session was replaced by the blocked pass's, and neither is kept at the end.
    expect(forgotten).toEqual(['fake-session-work-1']);
  });
});

test('the terminal view says which call a try resumes', async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir);
    // The fixture's own config: its default fake harness resumes too.
    edit(join(repo.dir, '.sail'), 'project.yaml', 'harness: { use: spy }', 'harness: { use: fake }');
    const ran = await runCaptured(['FAKE-1', '--workflow', 'passes'], repo.dir, { env: repo.env });
    expect(ran.stdout).toContain('work#2 resumes the session of work#1');
    expect(ran.stdout).toContain('work#3 resumes the session of work#2');
  });
});

test("a multi-step stage's agent step resumes its own step's session of the previous pass", async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir);
    const sail = join(repo.dir, '.sail');
    write(
      sail,
      'workflows/passes/stages/work/stage.ts',
      `import { agent, script, stage, z } from 'sail';

export const Out = z.object({ ok: z.boolean() });

const describe = agent('describe', {
  prompt: './prompt.md',
  resumePrompt: './resume.md',
  output: z.object({ note: z.string() }),
  model: 'deep',
  permissions: { read: ['**'], write: ['$STAGE_OUT/**'], commands: [] },
  budget: { maxTurns: 5, maxUsd: 2, maxMinutes: 5 },
});
const check = script('check', { run: './check.sh', output: Out });

export const work = stage('work', { output: Out, steps: [describe, check] });
`,
    );
    const checkSh = write(
      sail,
      'workflows/passes/stages/work/check.sh',
      `#!/usr/bin/env bash
if [ "$CALL" = 3 ]; then echo '{"ok":true}'; else echo '{"ok":false}'; fi
`,
    );
    chmodSync(checkSh, 0o755);
    edit(sail, 'workflows/passes/workflow.ts', 'run.stage(work, { feedback: iteration.previous })', 'run.stage(work)');
    edit(sail, 'workflows/passes/workflow.ts', "r.outcome !== 'done'", "r.outcome !== 'passed'");
    const note = (usage: object) => ({ outcome: 'done', output: { note: 'x' }, ...usage });
    const script = Object.fromEntries(
      [1, 2, 3].map((call) => [`work#${call}/describe`, [note({ usage: FRESH_WRITE, resumedUsage: RESUMED })]]),
    );
    writeFileSync(join(sail, 'fake', 'harness.json'), JSON.stringify(script));
    const forgotten: string[] = [];
    const end = await started(repo.dir, forgotten);
    expect(end.status).toBe('completed');
    const events = eventsOf(end);
    expect(sessionIds(events)).toEqual([
      ['work#1/describe', 'fake-session-work-1-describe'],
      ['work#2/describe', 'fake-session-work-1-describe'],
      ['work#3/describe', 'fake-session-work-1-describe'],
    ]);
    expect(resumes(events)).toEqual([
      ['work#1/describe', null],
      ['work#2/describe', 'work#1/describe'],
      ['work#3/describe', 'work#2/describe'],
    ]);
  });
});

test("a resumed pass of a memoryPrompt step sends one request with its first pass's schema, and no rules in its resume prompt", async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir);
    const sail = join(repo.dir, '.sail');
    edit(
      sail,
      'workflows/passes/stages/work/stage.ts',
      "model: 'deep',",
      "model: 'deep', memory: 'review', memoryPrompt: './memory.md',",
    );
    write(sail, 'memory/review.yaml', 'entries: []\n');
    write(sail, 'workflows/passes/stages/work/memory.md', 'Propose one memory entry, or none.\n');
    const requests: HarnessRequest[] = [];
    const adapters = await fakeAdapters(repo.dir, {}, { builtins: spyBuiltins([], true, requests) });
    const end = await runWorkflow({ cwd: repo.dir, adapters, workflow: 'passes', ticket: 'FAKE-1' });
    if ('refused' in end) throw new Error(`refused: ${end.refused}`);
    expect(end.status).toBe('completed');
    const first = requests.filter((request) => request.key === 'work#1');
    const second = requests.filter((request) => request.key === 'work#2');
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0]?.prompt).toContain('## Memory proposal');
    expect(second[0]?.resume?.sessionId).toBeDefined();
    expect(second[0]?.prompt).toStartWith('Pass again: fix what failed.\n');
    expect(second[0]?.prompt).not.toContain('## Memory proposal');
    expect(second[0]?.outputSchema).toEqual(first[0]?.outputSchema as Record<string, unknown>);
    expect(second[0]?.outputSchema).toHaveProperty('properties.memoryEntry');
  });
}, 90_000);
