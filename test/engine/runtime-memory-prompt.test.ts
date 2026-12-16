// A fake run of an agent step with a memory prompt (ADW-628): the engine sends it to the step's session after the step
// ended done, and records what came of it as `memory:proposal`, in result.json and, for an entry, as memory-proposal.json.
import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTINS } from '../../src/adapters/index';
import { type RunEnd, runWorkflow } from '../../src/engine/runtime';
import { validateRunDir } from '../../src/engine/schemas';
import { readEvents } from '../../src/events/consumers/ndjson';
import type { SailEvent } from '../../src/events/types';
import type { Builtins } from '../../src/ports/adapter';
import type { Harness, HarnessRequest } from '../../src/ports/harness';
import { fakeAdapters } from '../helpers/adapters';
import { copyFixture, edit, write } from '../helpers/fixture';
import { withTempRepo } from '../helpers/temp-repo';

const SPEC = 'workflows/ticket-to-pr/stages/spec';
const ENTRY = { id: 'demo-entry', memory: 'Say so in the report.', source: 'ADW-628', when: { keywords: ['report'] } };

interface Spy {
  forgotten: string[];
  requests: HarnessRequest[];
}

/** The built-ins plus a `spy` harness: the fake, with `resume` as asked, and what it was sent and told to forget. */
function spyBuiltins(spy: Spy, options: { resume?: boolean; failMemory?: boolean } = {}): Builtins {
  const fake = BUILTINS.fake?.harness;
  if (fake === undefined) throw new Error('no fake harness');
  return {
    ...BUILTINS,
    spy: {
      harness: {
        async create(config, context): Promise<Harness> {
          const inner = await fake.create(config, context);
          return {
            name: 'spy',
            capabilities: () => ({ ...inner.capabilities(), permissions: true, resume: options.resume ?? true }),
            run: async (request) => {
              spy.requests.push(request);
              if (request.memoryPrompt === true && options.failMemory === true) {
                return {
                  outcome: 'error',
                  message: 'the provider is down',
                  sessionId: 'x',
                  usage: { costUsd: 0 },
                  transcript: '',
                  raw: null,
                };
              }
              return inner.run(request);
            },
            forget: async ({ sessionId }) => {
              spy.forgotten.push(sessionId);
            },
          };
        },
      },
    },
  };
}

/** The fixture with `spec` on the memory `review` and a memory prompt, whose scripted answer proposes `memory`. */
function demo(repoDir: string, memory: unknown, withPrompt = true): void {
  const sail = copyFixture(repoDir);
  edit(
    sail,
    `${SPEC}/stage.ts`,
    "model: 'deep',",
    `model: 'deep', memory: 'review',${withPrompt ? " memoryPrompt: './memory.md'," : ''}`,
  );
  write(sail, `${SPEC}/memory.md`, 'Propose one memory entry, or none.\n');
  write(sail, 'memory/review.yaml', 'entries: []\n');
  const file = join(sail, 'fake', 'harness.json');
  const script = JSON.parse(readFileSync(file, 'utf8'));
  script.spec[0] = { ...script.spec[0], memory, memoryUsage: { costUsd: 0.25 } };
  writeFileSync(file, JSON.stringify(script));
  edit(sail, 'project.yaml', 'harness: { use: fake }', 'harness: { use: spy }');
}

async function started(cwd: string, spy: Spy, options: { resume?: boolean; failMemory?: boolean } = {}) {
  const adapters = await fakeAdapters(cwd, {}, { builtins: spyBuiltins(spy, options) });
  const end = await runWorkflow({ cwd, adapters, workflow: 'ticket-to-pr', ticket: 'FAKE-1', until: 'spec' });
  if ('refused' in end) throw new Error(`refused: ${end.refused}`);
  return end;
}

const proposals = (end: RunEnd) =>
  readEvents(end.dir).flatMap((event: SailEvent) =>
    event.type === 'memory:proposal' ? [{ outcome: event.outcome, id: event.id, reason: event.reason }] : [],
  );
const resultOf = (end: RunEnd) => JSON.parse(readFileSync(join(end.dir, '01-spec', 'call-1', 'result.json'), 'utf8'));
const fresh = (): Spy => ({ forgotten: [], requests: [] });

test('a valid entry is proposed: memory:proposal, memory-proposal.json in the call files and journal, and the step still done', async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, { entry: ENTRY });
    const end = await started(repo.dir, fresh());
    expect(proposals(end)).toEqual([{ outcome: 'proposed', id: 'demo-entry', reason: undefined }]);
    const result = resultOf(end);
    expect(result.outcome).toBe('done');
    expect(Object.keys(result.files).sort()).toEqual(['memory-proposal.json', 'spec.md']);
    expect(result.memoryPrompt).toMatchObject({ outcome: 'proposed', id: 'demo-entry' });
    const proposal = JSON.parse(
      readFileSync(join(end.dir, '01-spec', 'call-1', 'out', 'memory-proposal.json'), 'utf8'),
    );
    expect(proposal).toEqual({ memory: 'review', entry: ENTRY });
    const journal = readFileSync(join(end.dir, 'journal.ndjson'), 'utf8');
    expect(journal).toContain('memory-proposal.json');
    expect(readFileSync(join(end.dir, '01-spec', 'call-1', 'memory-prompt.md'), 'utf8')).toContain(
      'The memory holds no entries yet.',
    );
    expect(validateRunDir(end.dir).issues).toEqual([]);
  });
}, 90_000);

test.each([
  ['{ entry: null } gives none and no file', { entry: null }, { outcome: 'none' }, ['spec.md']],
  [
    'an entry that fails the schema is dropped as invalid',
    { entry: { id: 'Not Valid' } },
    { outcome: 'dropped', reason: 'invalid' },
    ['spec.md'],
  ],
  [
    'an answer that is no proposal is dropped as invalid',
    { oops: 1 },
    { outcome: 'dropped', reason: 'invalid' },
    ['spec.md'],
  ],
])(
  '%s, and the stage ends done with its own output',
  async (_name, memory, expected, files) => {
    await withTempRepo(async (repo) => {
      demo(repo.dir, memory);
      const end = await started(repo.dir, fresh());
      expect(
        proposals(end).map(({ outcome, reason }) => ({ outcome, ...(reason === undefined ? {} : { reason }) })),
      ).toEqual([expected] as never);
      const result = resultOf(end);
      expect(result.outcome).toBe('done');
      expect(Object.keys(result.files).sort()).toEqual(files);
      expect(result.output.tasks).toHaveLength(2);
    });
  },
  90_000,
);

test('a memory request the harness fails is recorded failed, and the stage ends done', async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, { entry: ENTRY });
    const end = await started(repo.dir, fresh(), { failMemory: true });
    expect(proposals(end)).toEqual([{ outcome: 'failed', id: undefined, reason: 'the provider is down' }]);
    expect(resultOf(end).outcome).toBe('done');
    expect(Object.keys(resultOf(end).files)).toEqual(['spec.md']);
  });
}, 90_000);

test('a harness that cannot resume a session is sent no memory prompt: skipped', async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, { entry: ENTRY });
    const spy = fresh();
    const end = await started(repo.dir, spy, { resume: false });
    expect(proposals(end).map(({ outcome }) => outcome)).toEqual(['skipped']);
    expect(spy.requests.filter((request) => request.key === 'spec#1')).toHaveLength(1);
    expect(resultOf(end).outcome).toBe('done');
  });
}, 90_000);

test("the memory prompt is a second request on the step's session, forgotten after it, and its spend joins the try's usage", async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, { entry: ENTRY });
    const spy = fresh();
    const end = await started(repo.dir, spy);
    const asked = spy.requests.filter((request) => request.key === 'spec#1');
    expect(asked.map((request) => request.memoryPrompt ?? false)).toEqual([false, true]);
    expect(asked[0]?.resumable).toBe(true);
    expect(asked[1]?.resume?.sessionId).toBe('fake-session-spec-1');
    expect(asked[1]?.budget).toEqual({ maxTurns: 5, maxMinutes: 5, maxUsd: 1 });
    expect(spy.forgotten).toEqual(['fake-session-spec-1']);
    const events = readEvents(end.dir);
    const summed = events
      .flatMap((event) => (event.type === 'harness:session_end' ? [event.usage.costUsd] : []))
      .reduce((sum, each) => sum + each, 0);
    // The scripted answer spends 0.3125 and the memory prompt 0.25.
    expect(resultOf(end).usage.costUsd).toBeCloseTo(0.5625, 6);
    expect(summed).toBeCloseTo(0.5625, 6);
    const summary = JSON.parse(readFileSync(join(end.dir, 'summary.json'), 'utf8'));
    expect(summary.totals.usage.costUsd).toBeCloseTo(0.5625, 6);
  });
}, 90_000);

test('a step with no memoryPrompt sends one request, and no memory:proposal', async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, { entry: ENTRY }, false);
    const spy = fresh();
    const end = await started(repo.dir, spy);
    expect(spy.requests.filter((request) => request.key === 'spec#1')).toHaveLength(1);
    expect(proposals(end)).toEqual([]);
    expect(resultOf(end).memoryPrompt).toBeUndefined();
  });
}, 90_000);

test("the summary's entry for the call holds the step's figures and the memory prompt's, added", async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, { entry: ENTRY });
    const end = await started(repo.dir, fresh());
    const summary = JSON.parse(readFileSync(join(end.dir, 'summary.json'), 'utf8'));
    const call = summary.calls.find((entry: { key: string }) => entry.key === 'spec#1');
    // The scripted answer spends 0.3125 in 4 turns, and the memory prompt 0.25 in its own turn.
    expect(call.costUsd).toBeCloseTo(0.5625, 6);
    expect(call.turns).toBeGreaterThan(4);
  });
}, 90_000);

test('the memory request is sent read-only: no write globs and no commands', async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, { entry: ENTRY });
    const spy = fresh();
    await started(repo.dir, spy);
    const asked = spy.requests.filter((request) => request.key === 'spec#1');
    expect(asked[0]?.permissions.write.length).toBeGreaterThan(0);
    expect(asked[1]?.permissions.write).toEqual([]);
    expect(asked[1]?.permissions.commands).toEqual([]);
    expect(asked[1]?.permissions.read).toEqual(asked[0]?.permissions.read as string[]);
  });
}, 90_000);

test('a try that ends blocked forgets the session it kept for the memory prompt', async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, { entry: ENTRY });
    const file = join(repo.dir, '.sail', 'fake', 'harness.json');
    const script = JSON.parse(readFileSync(file, 'utf8'));
    script.spec[0] = { outcome: 'blocked', reason: 'the ticket says nothing', usage: { costUsd: 0.1 } };
    writeFileSync(file, JSON.stringify(script));
    const spy = fresh();
    await started(repo.dir, spy);
    const asked = spy.requests.filter((request) => request.key === 'spec#1');
    expect(asked).toHaveLength(1);
    expect(asked[0]?.resumable).toBe(true);
    expect(spy.forgotten).toEqual(['fake-session-spec-1']);
  });
}, 90_000);
