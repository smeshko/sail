// sail's own `groom` workflow asking Jev first in the worth and questions checks, end to end through the CLI on the
// fakes: `jev-worth` and `jev-questions` ask before each agent, `jev-settled` records what Jev would have settled and
// whether each agent agreed, and with `jevFirst.settle` set to true in groom's `settings.json` a check Jev settles runs
// no agent.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { readStatus } from '../src/engine/run-dir';
import { readEvents } from '../src/events/consumers/ndjson';
import { seedHarness } from './helpers/fixture';
import { fakeTicket, GROOM_RUN, onlyRun, reseed, writeGroomRepo } from './helpers/groom-fixture';
import { runCaptured } from './helpers/run-captured';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

interface Options {
  /** Jev's probability of yes by question name, over the committed seed; `false` for no Jev adapter. */
  jev?: Record<string, number> | false;
  settle?: boolean;
  /** Seeded Jev as an arbitrary file, over the nouls. */
  rawJev?: object;
  /** Changes the repository's `.sail/` before it is committed. */
  prepare?: (sailDir: string) => void;
}

/** A groom repository on the fakes with `options` applied and committed. */
function groomRepo(repo: TempRepo, options: Options = {}): string {
  const sailDir = writeGroomRepo(repo, options.jev === false ? { jev: false } : {});
  if (options.jev !== undefined && options.jev !== false) {
    const path = join(sailDir, 'fake', 'jev.json');
    const seed = JSON.parse(readFileSync(path, 'utf8')) as { answers: Record<string, unknown> };
    for (const [name, noul] of Object.entries(options.jev)) seed.answers[name] = { type: 'noul', noul };
    writeFileSync(path, JSON.stringify(seed));
  }
  if (options.rawJev !== undefined) writeFileSync(join(sailDir, 'fake', 'jev.json'), JSON.stringify(options.rawJev));
  if (options.settle) {
    const file = join(sailDir, 'workflows', 'groom', 'settings.json');
    const settings = JSON.parse(readFileSync(file, 'utf8')) as { jevFirst: Record<string, unknown> };
    writeFileSync(file, JSON.stringify({ ...settings, jevFirst: { ...settings.jevFirst, settle: true } }));
  }
  options.prepare?.(sailDir);
  repo.git('add', '.sail');
  if (repo.git('status', '--porcelain').trim() !== '') repo.git('commit', '-q', '-m', 'seed the run');
  return sailDir;
}

async function groom(repo: TempRepo): Promise<string> {
  const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
  expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
  const dir = onlyRun(repo.dir);
  expect(readStatus(dir)).toEqual({ status: 'completed' });
  return dir;
}

const keysOf = (dir: string) => readJournal(dir).entries.map((entry) => entry.key);
const outputOf = (dir: string, key: string) => {
  const entry = readJournal(dir).entries.find((each) => each.key === key);
  if (entry === undefined) throw new Error(`no ${key} in the journal`);
  return entry.output as Record<
    string, // biome-ignore lint/suspicious/noExplicitAny: a journal output read by key
    any
  >;
};
const askedKeys = (dir: string) =>
  readEvents(dir)
    .filter((event) => event.type === 'jev:asked')
    .map((event) => event.key);
const findingsOf = (dir: string) => {
  const name = readdirSync(dir).find((each) => each.endsWith('-decide')) ?? 'x';
  return JSON.parse(readFileSync(join(dir, name, 'call-1', 'in', 'findings.json'), 'utf8'));
};

test('a groom run on the committed seeds asks Jev in jev-worth#1 and jev-questions#1 and still runs worth#1 and questions#1', async () => {
  await withTempRepo(async (repo) => {
    groomRepo(repo);
    const dir = await groom(repo);
    const keys = keysOf(dir);
    for (const key of ['jev-worth#1', 'worth#1', 'jev-questions#1', 'questions#1', 'jev-settled#1'])
      expect(keys).toContain(key);
    expect(keys.indexOf('jev-questions#1')).toBeLessThan(keys.indexOf('questions#1'));
    expect(askedKeys(dir)).toContain('jev-worth#1');
    expect(askedKeys(dir)).toContain('jev-questions#1');
  });
}, 120_000);

test('the record of a run on the committed seeds shows Jev settling both checks in shadow mode, agreeing on worth and not on questions', async () => {
  await withTempRepo(async (repo) => {
    groomRepo(repo);
    const dir = await groom(repo);
    const decided = outputOf(dir, 'decide#1');
    const record = outputOf(dir, 'jev-settled#1');
    expect(record).toMatchObject({ settle: false, settled: 0, wouldSettle: 2, confirmed: decided.questions.length });
    expect(record.worth).toMatchObject({
      asked: true,
      settles: true,
      settled: false,
      thresholds: { keep: 0.8, stale: 0.2 },
      answers: [
        { id: 'worth-keep', yes: 0.9 },
        { id: 'worth-stale', yes: 0.05 },
      ],
      agent: { verdict: 'keep', confidence: 0.7, stale: false },
      agreed: true,
    });
    expect(record.questions).toMatchObject({
      settles: true,
      thresholds: { none: 0.8 },
      answers: [{ id: 'questions-none', yes: 0.9 }],
      agent: { questions: 1 },
      agreed: false,
    });
  });
}, 120_000);

test("with the setting off and Jev seeded to settle both checks, decide's findings are the agents' outputs", async () => {
  await withTempRepo(async (repo) => {
    groomRepo(repo);
    const dir = await groom(repo);
    const findings = findingsOf(dir);
    expect(findings.worth.confidence).toBe(0.7);
    expect(findings.worth.merges).toHaveLength(1);
    expect(findings.questions.questions).toHaveLength(1);
  });
}, 120_000);

test('with no Jev adapter, and with a Jev answering 503, the run completes and records asked false for each check', async () => {
  for (const options of [{ jev: false as const }, { rawJev: { error: { status: 503, detail: 'down' } } }]) {
    await withTempRepo(async (repo) => {
      groomRepo(repo, options);
      const dir = await groom(repo);
      const record = outputOf(dir, 'jev-settled#1');
      expect(record.wouldSettle).toBe(0);
      expect(record.settled).toBe(0);
      expect(record.worth.asked).toBe(false);
      expect(record.worth.note).not.toBe('');
      expect(record.questions.asked).toBe(false);
      expect(record.worth.agreed).toBeNull();
      expect(findingsOf(dir).worth.confidence).toBe(0.7);
    });
  }
}, 240_000);

test('a worth agent seeded to cancel runs no questions check, asks no questions question and records questions null', async () => {
  await withTempRepo(async (repo) => {
    groomRepo(repo, { prepare: (sailDir) => reseed(sailDir, 'worth', (output) => (output.verdict = 'cancel')) });
    const dir = await groom(repo);
    const keys = keysOf(dir);
    expect(keys).not.toContain('jev-questions#1');
    expect(keys).not.toContain('questions#1');
    expect(askedKeys(dir)).not.toContain('jev-questions#1');
    const record = outputOf(dir, 'jev-settled#1');
    expect(record.questions).toBeNull();
    expect(record.worth.agreed).toBe(false);
  });
}, 120_000);

test('with settle true and Jev settling both checks, no agent runs and decide sees a keep with no merges and no questions', async () => {
  await withTempRepo(async (repo) => {
    groomRepo(repo, { settle: true });
    const dir = await groom(repo);
    const keys = keysOf(dir);
    expect(keys).not.toContain('worth#1');
    expect(keys).not.toContain('questions#1');
    const findings = findingsOf(dir);
    expect(findings.worth).toMatchObject({ verdict: 'keep', confidence: 0.9, merges: [], stale: false });
    expect(findings.questions).toEqual({ questions: [] });
    const record = outputOf(dir, 'jev-settled#1');
    expect(record).toMatchObject({ settle: true, settled: 2, wouldSettle: 2 });
    const header = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    expect(header.settings.jevFirst).toEqual({ settle: true, keep: 0.8, stale: 0.2, none: 0.8 });
    expect(record.worth).toMatchObject({ settled: true, agent: null, agreed: null });
    expect(record.questions).toMatchObject({ settled: true, agent: null });
  });
}, 120_000);

test('with settle true, worth-keep seeded 0.5 or worth-stale seeded 0.5 runs the worth agent', async () => {
  for (const jev of [{ 'worth-keep': 0.5 }, { 'worth-stale': 0.5 }]) {
    await withTempRepo(async (repo) => {
      groomRepo(repo, { settle: true, jev });
      const dir = await groom(repo);
      expect(keysOf(dir)).toContain('worth#1');
      const record = outputOf(dir, 'jev-settled#1');
      expect(record.worth).toMatchObject({ settles: false, settled: false });
      expect(record).toMatchObject({ settled: 1, wouldSettle: 1 });
    });
  }
}, 240_000);

test('with settle true and questions-none seeded 0.3, the questions agent runs', async () => {
  await withTempRepo(async (repo) => {
    groomRepo(repo, { settle: true, jev: { 'questions-none': 0.3 } });
    const dir = await groom(repo);
    const keys = keysOf(dir);
    expect(keys).not.toContain('worth#1');
    expect(keys).toContain('questions#1');
    expect(findingsOf(dir).questions.questions).toHaveLength(1);
  });
}, 120_000);

test('with settle true, Jev settling worth and a decide seeded to cancel, the cancel is reported and not applied', async () => {
  await withTempRepo(async (repo) => {
    groomRepo(repo, {
      settle: true,
      prepare: (sailDir) => {
        const [answer] = JSON.parse(readFileSync(join(sailDir, 'fake', 'harness.json'), 'utf8')).decide;
        answer.output.actions = [{ kind: 'cancel', reason: 'a tidy-up nobody would notice' }];
        answer.output.questions = [];
        seedHarness(sailDir, 'decide', [answer]);
      },
    });
    await groom(repo);
    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    expect(ticket.state.type).toBe('unstarted');
    const comment = ticket.comments.at(-1)?.body ?? '';
    expect(comment).toContain('- reported, not marked: cancel (');
    expect(comment).not.toContain('- applied: cancel');
  });
}, 120_000);
