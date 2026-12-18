// sail's own `bug-finder` workflow, end to end through the CLI on the fakes: `sail run --workflow bug-finder` in a
// temporary repository that holds a copy of the repository's own `.sail/`, its ports all fake (.sail/fake/*.json): at
// most one ticket per run, and none unless a candidate's evidence exists and passes the rubric.
import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_FAILED, EXIT_OK } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { readStatus } from '../src/engine/run-dir';
import { seedHarness } from './helpers/fixture';
import { onlyRun } from './helpers/groom-fixture';
import { OWN_SAIL, writeOwnSail } from './helpers/own-sail';
import { runCaptured } from './helpers/run-captured';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

type Candidate = { title: string; evidence: { file: string; line: number; shows: string }[] } & Record<string, unknown>;

const seeds = () => JSON.parse(readFileSync(join(OWN_SAIL, 'fake', 'harness.json'), 'utf8'));
const judged = (candidate: number, overrides: Record<string, unknown> = {}) => ({
  candidate,
  real: true,
  shown: true,
  reached: true,
  uncovered: true,
  worth: true,
  why: 'ok',
  ...overrides,
});

/** A repository with sail's own `.sail/` on the fakes, `change` editing the seeds, committed. */
function bugRepo(repo: TempRepo, change?: (sail: string) => void): void {
  const sail = writeOwnSail(repo);
  change?.(sail);
  repo.git('add', '.sail');
  repo.git('commit', '-q', '-m', 'seed', '--allow-empty');
}

/** Replaces one agent's answer's output. */
// biome-ignore lint/suspicious/noExplicitAny: a seeded answer is JSON the test edits by path
function answer(sail: string, stage: string, change: (answer: Record<string, any>) => void): void {
  const [first] = seeds()[stage];
  change(first);
  seedHarness(sail, stage, [first]);
}

/** The tickets the run created: those the fake holds after it that its seed didn't. */
function created(repoDir: string): { ticketKey: string; title: string; labels: string[]; description: string }[] {
  const state = join(repoDir, '.sail-runs', 'fake', 'tickets.json');
  const read = (path: string) => JSON.parse(readFileSync(path, 'utf8')).tickets as { ticketKey: string }[];
  const seeded = new Set(read(join(repoDir, '.sail', 'fake', 'tickets.json')).map((ticket) => ticket.ticketKey));
  const after = existsSync(state) ? read(state) : [];
  return after.filter((ticket) => !seeded.has(ticket.ticketKey)) as ReturnType<typeof created>;
}

async function bugFinder(repo: TempRepo) {
  const { code, stderr } = await runCaptured(['run', '--workflow', 'bug-finder'], repo.dir, { env: repo.env });
  const dir = onlyRun(repo.dir);
  return { code, stderr, dir, status: readStatus(dir), keys: readJournal(dir).entries.map((entry) => entry.key) };
}

const ALL = [
  'intake#1',
  'open-tickets#1',
  'focus#1',
  'find-bugs#1',
  'check-evidence#1',
  'select-bug#1',
  'file-follow-ups#1',
];

test('on the committed seeds the run completes and files one bug ticket with its evidence, its trigger and its labels', async () => {
  await withTempRepo(async (repo) => {
    bugRepo(repo);
    const ran = await bugFinder(repo);
    expect({ code: ran.code, stderr: ran.stderr, status: ran.status }).toEqual({
      code: EXIT_OK,
      stderr: '',
      status: { status: 'completed' },
    });
    expect(ran.keys).toEqual(ALL);
    const [ticket] = created(repo.dir);
    expect(created(repo.dir)).toHaveLength(1);
    expect([...(ticket?.labels ?? [])].sort()).toEqual(['bug', 'bug-finder', 'groom']);
    expect(ticket?.description).toMatch(/Evidence:\n- `\.sail\/lib\/demo\.mjs:\d+`: /);
    expect(ticket?.description).toContain('Reached by: ');
    expect(ticket?.description).toContain('From the bug finder: sail run tick-bug-finder-');
  });
}, 180_000);

test('a finder that returns no candidates ends completed after find-bugs and files no ticket', async () => {
  await withTempRepo(async (repo) => {
    bugRepo(repo, (sail) => answer(sail, 'find-bugs', (a) => (a.output.candidates = [])));
    const ran = await bugFinder(repo);
    expect({ code: ran.code, status: ran.status }).toEqual({ code: EXIT_OK, status: { status: 'completed' } });
    expect(ran.keys).toEqual(ALL.slice(0, 4));
    expect(created(repo.dir)).toEqual([]);
  });
}, 180_000);

test('a candidate citing a file that does not exist is dropped by check-evidence, and no ticket is filed', async () => {
  await withTempRepo(async (repo) => {
    bugRepo(repo, (sail) =>
      answer(sail, 'find-bugs', (a) => (a.output.candidates[0].evidence[0].file = 'src/no-such-file.ts')),
    );
    const ran = await bugFinder(repo);
    expect({ code: ran.code, status: ran.status }).toEqual({ code: EXIT_OK, status: { status: 'completed' } });
    expect(ran.keys).toEqual(ALL.slice(0, 5));
    const call = readJournal(ran.dir).entries.find((entry) => entry.key === 'check-evidence#1');
    const output = (call as unknown as { output: { kept: unknown[]; dropped: { problems: string[] }[] } }).output;
    expect(output.kept).toEqual([]);
    expect(output.dropped).toHaveLength(1);
    expect(output.dropped[0]?.problems.join('\n')).toContain('src/no-such-file.ts');
    expect(created(repo.dir)).toEqual([]);
  });
}, 180_000);

test('five open tickets of its own end the run completed after open-tickets, with no agent call', async () => {
  await withTempRepo(async (repo) => {
    bugRepo(repo, (sail) => {
      const path = join(sail, 'fake', 'tickets.json');
      const world = JSON.parse(readFileSync(path, 'utf8'));
      for (let n = 10; n < 15; n++)
        world.tickets.push({
          ...world.tickets[0],
          ticketKey: `FAKE-${n}`,
          title: `Own ${n}`,
          labels: ['bug-finder'],
          state: { type: 'unstarted', name: 'Backlog' },
        });
      Bun.write(path, JSON.stringify(world));
    });
    const ran = await bugFinder(repo);
    expect({ code: ran.code, status: ran.status }).toEqual({ code: EXIT_OK, status: { status: 'completed' } });
    expect(ran.keys).toEqual(['intake#1', 'open-tickets#1']);
    expect(created(repo.dir)).toEqual([]);
  });
}, 180_000);

test('of two candidates that both pass, the one selected is filed, and only it', async () => {
  await withTempRepo(async (repo) => {
    bugRepo(repo, (sail) => {
      answer(sail, 'find-bugs', (a) => {
        const first = a.output.candidates[0] as Candidate;
        a.output.candidates = [first, { ...first, title: 'The second candidate' }];
      });
      answer(sail, 'select-bug', (a) => {
        a.output = { judged: [judged(0), judged(1)], selected: 1 };
      });
    });
    const ran = await bugFinder(repo);
    expect({ code: ran.code, status: ran.status }).toEqual({ code: EXIT_OK, status: { status: 'completed' } });
    expect(created(repo.dir).map((ticket) => ticket.title)).toEqual(['The second candidate']);
  });
}, 180_000);

test.each([
  ['a point of its rubric false', { judged: [judged(0, { worth: false })], selected: 0 }],
  ['no candidate selected', { judged: [judged(0)], selected: null }],
])(
  'a selection with %s ends completed after select-bug and files no ticket',
  async (_name, output) => {
    await withTempRepo(async (repo) => {
      bugRepo(repo, (sail) => answer(sail, 'select-bug', (a) => (a.output = output)));
      const ran = await bugFinder(repo);
      expect({ code: ran.code, status: ran.status }).toEqual({ code: EXIT_OK, status: { status: 'completed' } });
      expect(ran.keys).toEqual(ALL.slice(0, 6));
      expect(created(repo.dir)).toEqual([]);
    });
  },
  180_000,
);

test('a finder that ends blocked fails the run and files no ticket', async () => {
  await withTempRepo(async (repo) => {
    bugRepo(repo, (sail) =>
      seedHarness(sail, 'find-bugs', [{ outcome: 'blocked', reason: 'cannot read the focus', messages: [], turns: 1 }]),
    );
    const ran = await bugFinder(repo);
    expect(ran.code).toBe(EXIT_FAILED);
    expect(created(repo.dir)).toEqual([]);
  });
}, 180_000);
