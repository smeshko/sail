// A fake run of an agent step with a memory prompt (ADW-662): its rules end the step's prompt, the entry travels in the
// optional `memoryEntry` of the step's own output, and the engine records what came of it as `memory:proposal`, in
// result.json and, for an entry, as memory-proposal.json. One request is sent, and no second one.
import { expect, test } from 'bun:test';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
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
function spyBuiltins(spy: Spy, options: { resume?: boolean } = {}): Builtins {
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

/** The fixture with `spec` on the memory `review` and a memory prompt, whose scripted output holds `entry` as `memoryEntry`. */
function demo(repoDir: string, entry: unknown, withPrompt = true, memoryFile = 'entries: []\n'): void {
  const sail = copyFixture(repoDir);
  edit(
    sail,
    `${SPEC}/stage.ts`,
    "model: 'deep',",
    `model: 'deep', memory: 'review',${withPrompt ? " memoryPrompt: './memory.md'," : ''}`,
  );
  write(sail, `${SPEC}/memory.md`, 'Propose one memory entry, or none.\n');
  write(sail, 'memory/review.yaml', memoryFile);
  const file = join(sail, 'fake', 'harness.json');
  const script = JSON.parse(readFileSync(file, 'utf8'));
  const first = script.spec[0];
  script.spec[0] = { ...first, output: entry === undefined ? first.output : { ...first.output, memoryEntry: entry } };
  writeFileSync(file, JSON.stringify(script));
  edit(sail, 'project.yaml', 'harness: { use: fake }', 'harness: { use: spy }');
}

async function started(cwd: string, spy: Spy, options: { resume?: boolean } = {}) {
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
const asked = (spy: Spy) => spy.requests.filter((request) => request.key === 'spec#1');

test('a valid entry is proposed: memory:proposal, memory-proposal.json in the call files and journal, and no memoryEntry in the output', async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, ENTRY);
    const end = await started(repo.dir, fresh());
    expect(proposals(end)).toEqual([{ outcome: 'proposed', id: 'demo-entry', reason: undefined }]);
    const result = resultOf(end);
    expect(result.outcome).toBe('done');
    expect(Object.keys(result.files).sort()).toEqual(['memory-proposal.json', 'spec.md']);
    expect(result.memoryPrompt).toEqual({ outcome: 'proposed', id: 'demo-entry' });
    expect(result.output).not.toHaveProperty('memoryEntry');
    expect(result.output.tasks).toHaveLength(2);
    const proposal = JSON.parse(
      readFileSync(join(end.dir, '01-spec', 'call-1', 'out', 'memory-proposal.json'), 'utf8'),
    );
    expect(proposal).toEqual({ memory: 'review', entry: ENTRY });
    expect(readFileSync(join(end.dir, 'journal.ndjson'), 'utf8')).toContain('memory-proposal.json');
    const prompt = readFileSync(join(end.dir, '01-spec', 'call-1', 'prompt.md'), 'utf8');
    expect(prompt).toContain('## Memory proposal\n\nPropose one memory entry, or none.');
    expect(prompt.trimEnd().endsWith('The memory holds no entries yet.')).toBe(true);
    expect(validateRunDir(end.dir).issues).toEqual([]);
  });
}, 90_000);

test.each([
  ['no memoryEntry', undefined, { outcome: 'none' }],
  ['a null memoryEntry', null, { outcome: 'none' }],
  ['an entry that fails the schema', { id: 'Not Valid' }, { outcome: 'dropped', reason: 'invalid' }],
  ['an entry that is no object', 'remember this', { outcome: 'dropped', reason: 'invalid' }],
])(
  '%s is recorded as the proposal, with no file, and the step ends done with its own output and one request',
  async (_name, entry, expected) => {
    await withTempRepo(async (repo) => {
      demo(repo.dir, entry);
      const spy = fresh();
      const end = await started(repo.dir, spy);
      expect(
        proposals(end).map(({ outcome, reason }) => ({ outcome, ...(reason === undefined ? {} : { reason }) })),
      ).toEqual([expected] as never);
      const result = resultOf(end);
      expect(result.outcome).toBe('done');
      expect(Object.keys(result.files)).toEqual(['spec.md']);
      expect(result.output.tasks).toHaveLength(2);
      expect(asked(spy)).toHaveLength(1);
    });
  },
  90_000,
);

test("a memory prompt step sends one request, with memoryEntry optional in its schema, no kept session and the one session's spend", async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, ENTRY);
    const spy = fresh();
    const end = await started(repo.dir, spy);
    const [only, ...more] = asked(spy);
    expect(more).toEqual([]);
    expect(only?.resumable).toBeUndefined();
    expect(only).not.toHaveProperty('memoryPrompt');
    const schema = only?.outputSchema as { properties: Record<string, unknown>; required?: string[] };
    expect(schema.properties.memoryEntry).toBeDefined();
    expect(schema.required ?? []).not.toContain('memoryEntry');
    expect(spy.forgotten).toEqual([]);
    const summed = readEvents(end.dir)
      .flatMap((event) => (event.type === 'harness:session_end' ? [event.usage.costUsd] : []))
      .reduce((sum, each) => sum + each, 0);
    expect(resultOf(end).usage.costUsd).toBeCloseTo(0.3125, 6);
    expect(summed).toBeCloseTo(0.3125, 6);
    const summary = JSON.parse(readFileSync(join(end.dir, 'summary.json'), 'utf8'));
    expect(summary.calls.find((entry: { key: string }) => entry.key === 'spec#1').costUsd).toBeCloseTo(0.3125, 6);
  });
}, 90_000);

test('a harness that cannot resume a session gets the rules like any other, and the entry is proposed', async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, ENTRY);
    const spy = fresh();
    const end = await started(repo.dir, spy, { resume: false });
    expect(proposals(end).map(({ outcome }) => outcome)).toEqual(['proposed']);
    expect(asked(spy)).toHaveLength(1);
    expect(asked(spy)[0]?.prompt).toContain('## Memory proposal');
  });
}, 90_000);

test('a rules file that is missing is recorded failed, and the step runs without the rules and the field', async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, ENTRY);
    rmSync(join(repo.dir, '.sail', SPEC, 'memory.md'));
    const spy = fresh();
    const end = await started(repo.dir, spy);
    expect(proposals(end).map(({ outcome }) => outcome)).toEqual(['failed']);
    expect(proposals(end)[0]?.reason).toContain('memory.md');
    const result = resultOf(end);
    expect(result.outcome).toBe('done');
    expect(Object.keys(result.files)).toEqual(['spec.md']);
    expect(asked(spy)[0]?.prompt).not.toContain('## Memory proposal');
    expect(asked(spy)[0]?.outputSchema).not.toHaveProperty('properties.memoryEntry');
  });
}, 90_000);

test('a step with no memoryPrompt is sent its own schema, and emits no memory:proposal', async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, ENTRY, false);
    const spy = fresh();
    const end = await started(repo.dir, spy);
    expect(asked(spy)).toHaveLength(1);
    expect(asked(spy)[0]?.outputSchema).not.toHaveProperty('properties.memoryEntry');
    expect(proposals(end)).toEqual([]);
    expect(resultOf(end).memoryPrompt).toBeUndefined();
  });
}, 90_000);

test('a try that ends blocked emits no memory:proposal and forgets no session', async () => {
  await withTempRepo(async (repo) => {
    demo(repo.dir, ENTRY);
    const file = join(repo.dir, '.sail', 'fake', 'harness.json');
    const script = JSON.parse(readFileSync(file, 'utf8'));
    script.spec[0] = { outcome: 'blocked', reason: 'the ticket says nothing', usage: { costUsd: 0.1 } };
    writeFileSync(file, JSON.stringify(script));
    const spy = fresh();
    const end = await started(repo.dir, spy);
    expect(asked(spy)).toHaveLength(1);
    expect(proposals(end)).toEqual([]);
    expect(spy.forgotten).toEqual([]);
  });
}, 90_000);

test("the memory's ids, every entry's, end the rules", async () => {
  await withTempRepo(async (repo) => {
    const other = { ...ENTRY, id: 'other-entry', when: { keywords: ['nothing-matches'] } };
    const yaml = `entries:\n${[ENTRY, other].map((e) => `  - ${JSON.stringify(e)}\n`).join('')}`;
    demo(repo.dir, undefined, true, yaml);
    const spy = fresh();
    await started(repo.dir, spy);
    expect(asked(spy)[0]?.prompt.trimEnd().endsWith('The memory already holds: demo-entry, other-entry.')).toBe(true);
  });
}, 90_000);
