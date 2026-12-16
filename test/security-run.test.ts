// sail's own `security` workflow, end to end through the CLI on the fakes: `sail run --workflow security` in a
// temporary repository that holds a copy of the repository's own `.sail/` and a small tree with a seeded
// vulnerability (test/fixtures/security/repo/), so its areas are `.sail`, `src/render` and `src/shell`. The agents are
// scripted by .sail/fake/harness.json: `check-class#1` reports two candidates, every other class none, and
// `confirm-finding#1` confirms the first while `#2` rejects the second.
import { expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_FAILED, EXIT_OK } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { readEvents } from '../src/events/consumers/ndjson';
import { seedHarness } from './helpers/fixture';
import { nouls, writeOwnSail } from './helpers/own-sail';
import { sail } from './helpers/sail-process';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

const TREE = join(import.meta.dir, 'fixtures', 'security', 'repo');
const FIRST = 'The shell runner passes its argument into a shell command line';
const SECOND = 'The page renderer builds markup from its title';
const CLASSES = ['untrusted-input', 'injection', 'permissions', 'secrets', 'new-hosts', 'dependencies'];

/** A repository holding the repository's own `.sail/` and the fixture tree, committed, after `seed` changed the seeds. */
function securityRepo(repo: TempRepo, seed?: (sail: string) => void, jev?: object): string {
  const sail = writeOwnSail(repo, jev === undefined ? {} : { jev });
  cpSync(TREE, repo.dir, { recursive: true });
  seed?.(sail);
  repo.git('add', '.sail', 'src');
  repo.git('commit', '-q', '-m', 'seed');
  return sail;
}

// A process of its own: a process opens one run per `.sail/`, and some cases run twice.
async function security(repo: TempRepo) {
  const { code, stderr } = await sail(repo.dir, repo.env, ['run', '--workflow', 'security']);
  return { code, stderr };
}

/** The run directories of `.sail-runs/`, oldest first: the entries holding a `run.json`, so the record is no run. */
function runsOf(repoDir: string): string[] {
  const root = join(repoDir, '.sail-runs');
  return readdirSync(root)
    .filter((name) => existsSync(join(root, name, 'run.json')))
    .sort()
    .map((name) => join(root, name));
}

const lastRun = (repoDir: string) => runsOf(repoDir).at(-1) as string;
const keysOf = (dir: string) => readJournal(dir).entries.map((entry) => entry.key);
const outputOf = (dir: string, key: string) =>
  readJournal(dir).entries.find((entry) => entry.key === key)?.output as Record<string, unknown>;
const recordOf = (repoDir: string) =>
  JSON.parse(readFileSync(join(repoDir, '.sail-runs', 'security-coverage.json'), 'utf8')) as unknown;
const resultOf = (dir: string) =>
  (JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as { result?: Record<string, unknown> }).result ?? {};

test('a tick run checks every class, confirms each candidate, records the areas and returns one confirmed and one dropped', async () => {
  await withTempRepo(async (repo) => {
    securityRepo(repo);
    expect(await security(repo)).toEqual({ code: EXIT_OK, stderr: '' });
    const dir = lastRun(repo.dir);
    // A group's calls are journaled as they complete, so each group is compared as a set.
    const keys = keysOf(dir);
    expect(keys.slice(0, 2)).toEqual(['intake#1', 'pick-areas#1']);
    expect(keys.slice(2, 8).sort()).toEqual(CLASSES.map((_, index) => `check-class#${index + 1}`));
    expect(keys.slice(8, 10).sort()).toEqual(['confirm-finding#1', 'confirm-finding#2']);
    expect(keys.slice(10)).toEqual(['file-follow-ups#1', 'record-coverage#1']);
    expect((JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as { source: { kind: string } }).source.kind).toBe(
      'tick',
    );

    const result = resultOf(dir);
    expect(result.confirmed).toMatchObject([{ classId: 'untrusted-input', title: FIRST, file: 'src/shell/run.mjs' }]);
    expect(result.dropped).toEqual([
      { title: SECOND, reason: 'src/render/page.mjs:4 escapes the title on every path that reaches it.' },
    ]);
    expect(recordOf(repo.dir)).toEqual({ version: 1, runs: 1, areas: { '.sail': 1, 'src/render': 1 } });
  });
}, 120_000);

test('the next run starts on the area the first did not cover', async () => {
  await withTempRepo(async (repo) => {
    securityRepo(repo);
    await security(repo);
    expect(outputOf(lastRun(repo.dir), 'pick-areas#1').areas).toEqual(['.sail', 'src/render']);
    expect((await security(repo)).code).toBe(EXIT_OK);
    expect(runsOf(repo.dir)).toHaveLength(2);
    expect(outputOf(lastRun(repo.dir), 'pick-areas#1').areas).toEqual(['src/shell', '.sail']);
    expect(recordOf(repo.dir)).toEqual({
      version: 1,
      runs: 2,
      areas: { '.sail': 2, 'src/render': 1, 'src/shell': 2 },
    });
  });
}, 120_000);

test('an unreadable coverage record starts the rotation again', async () => {
  await withTempRepo(async (repo) => {
    securityRepo(repo);
    await security(repo);
    writeFileSync(join(repo.dir, '.sail-runs', 'security-coverage.json'), 'not json');
    expect((await security(repo)).code).toBe(EXIT_OK);
    expect(outputOf(lastRun(repo.dir), 'pick-areas#1').areas).toEqual(['.sail', 'src/render']);
  });
}, 120_000);

test('a run in which no class reports a candidate asks for no confirm-finding and ends completed', async () => {
  await withTempRepo(async (repo) => {
    securityRepo(repo, (sail) => seedHarness(sail, 'check-class#1', [JSON.parse(NONE)]));
    expect((await security(repo)).code).toBe(EXIT_OK);
    const keys = keysOf(lastRun(repo.dir));
    expect(keys.filter((key) => key.startsWith('confirm-finding'))).toEqual([]);
    expect(keys.at(-1)).toBe('record-coverage#1');
    expect(resultOf(lastRun(repo.dir)).confirmed).toEqual([]);
  });
}, 120_000);

const NONE = JSON.stringify({
  outcome: 'done',
  output: { candidates: [], checked: ['.sail'] },
  messages: ['Found nothing.'],
  turns: 2,
  usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, costUsd: 0.01 },
});
const INVALID = { outcome: 'done', output: { candidates: 'none' }, messages: ['x'], turns: 1 };

test('every class check in error fails the run and writes no record; one in error is listed as unchecked', async () => {
  await withTempRepo(async (repo) => {
    securityRepo(repo, (sail) => {
      seedHarness(sail, 'check-class#1', [INVALID]);
      seedHarness(sail, 'check-class', [INVALID]);
    });
    const failed = await security(repo);
    expect(failed.code).toBe(EXIT_FAILED);
    expect(readFileSync(join(lastRun(repo.dir), 'summary.json'), 'utf8')).toContain('no class could be checked');
    expect(existsSync(join(repo.dir, '.sail-runs', 'security-coverage.json'))).toBe(false);
  });
  await withTempRepo(async (repo) => {
    securityRepo(repo, (sail) => seedHarness(sail, 'check-class#3', [INVALID]));
    expect((await security(repo)).code).toBe(EXIT_OK);
    expect(resultOf(lastRun(repo.dir)).unchecked).toEqual(['permissions']);
    // An unchecked class leaves the areas unrecorded, so the next run checks them again.
    expect(keysOf(lastRun(repo.dir))).not.toContain('record-coverage#1');
    expect(existsSync(join(repo.dir, '.sail-runs', 'security-coverage.json'))).toBe(false);
  });
}, 120_000);

test('the roster gives check-class and confirm-finding no commands', async () => {
  await withTempRepo(async (repo) => {
    securityRepo(repo);
    await security(repo);
    const run = JSON.parse(readFileSync(join(lastRun(repo.dir), 'run.json'), 'utf8')) as {
      stages: Record<string, { permissions: { commands: string[] } }>;
    };
    expect(run.stages['check-class']?.permissions.commands).toEqual([]);
    expect(run.stages['confirm-finding']?.permissions.commands).toEqual([]);
  });
}, 120_000);

interface FakeTicket {
  ticketKey: string;
  title: string;
  description: string;
  labels: string[];
  comments: { body: string }[];
}
/** The tickets as the fake holds them after a run: its state file, or the seed while nothing has changed it. */
function ticketsOf(repoDir: string): FakeTicket[] {
  const state = join(repoDir, '.sail-runs', 'fake', 'tickets.json');
  const path = existsSync(state) ? state : join(repoDir, '.sail', 'fake', 'tickets.json');
  return (JSON.parse(readFileSync(path, 'utf8')) as { tickets: FakeTicket[] }).tickets;
}
const created = (dir: string) => readEvents(dir).filter((event) => event.type === 'ticket:created');
const SEEDED = (repoDir: string) =>
  (JSON.parse(readFileSync(join(repoDir, '.sail', 'fake', 'tickets.json'), 'utf8')) as { tickets: unknown[] }).tickets
    .length;

test('the confirmed finding is filed as one ticket labelled bug and groom, ending with the run and naming its file', async () => {
  await withTempRepo(async (repo) => {
    securityRepo(repo);
    expect((await security(repo)).code).toBe(EXIT_OK);
    const dir = lastRun(repo.dir);
    expect(created(dir)).toHaveLength(1);
    const tickets = ticketsOf(repo.dir);
    expect(tickets).toHaveLength(SEEDED(repo.dir) + 1);
    const filed = tickets.at(-1) as FakeTicket;
    expect(filed.title).toBe(FIRST);
    expect(filed.labels).toEqual(['bug', 'groom']);
    expect(filed.description).toContain('Reached by:');
    expect(filed.description).toContain('src/shell/run.mjs');
    expect(filed.description.trimEnd().endsWith(`From the security check: sail run ${dir.split('/').at(-1)}`)).toBe(
      true,
    );
    expect(outputOf(dir, 'file-follow-ups#1').filed).toHaveLength(1);
  });
}, 120_000);

test('the rejected candidate files no ticket and is listed as dropped', async () => {
  await withTempRepo(async (repo) => {
    securityRepo(repo);
    await security(repo);
    expect(ticketsOf(repo.dir).some((ticket) => ticket.title === SECOND)).toBe(false);
    expect((resultOf(lastRun(repo.dir)).dropped as { title: string }[]).map((each) => each.title)).toEqual([SECOND]);
  });
}, 120_000);

test('a confirmation in error leaves its candidate unconfirmed, not dropped, and records no coverage', async () => {
  await withTempRepo(async (repo) => {
    securityRepo(repo, (sail) =>
      seedHarness(sail, 'confirm-finding#1', [
        { outcome: 'done', output: { confirmed: 'x' }, messages: ['x'], turns: 1 },
      ]),
    );
    expect((await security(repo)).code).toBe(EXIT_OK);
    const dir = lastRun(repo.dir);
    const result = resultOf(dir);
    expect((result.unconfirmed as { title: string }[]).map((each) => each.title)).toEqual([FIRST]);
    expect((result.dropped as { title: string }[]).map((each) => each.title)).toEqual([SECOND]);
    expect(keysOf(dir)).not.toContain('record-coverage#1');
    expect(existsSync(join(repo.dir, '.sail-runs', 'security-coverage.json'))).toBe(false);
  });
}, 120_000);

const REFUSED = { outcome: 'done', output: { confirmed: false, reason: 'refuted' }, messages: ['No.'], turns: 1 };

test('a run in which nothing is confirmed ends completed, files no ticket and calls no file-follow-ups', async () => {
  await withTempRepo(async (repo) => {
    securityRepo(repo, (sail) => seedHarness(sail, 'confirm-finding#1', [REFUSED]));
    expect((await security(repo)).code).toBe(EXIT_OK);
    const dir = lastRun(repo.dir);
    expect(created(dir)).toEqual([]);
    expect(keysOf(dir).some((key) => key.startsWith('file-follow-ups'))).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')).status).toBe('completed');
  });
}, 120_000);

test('a finding Jev answers as the same work as an open ticket is skipped, naming that ticket, and commented on it', async () => {
  await withTempRepo(async (repo) => {
    securityRepo(repo, undefined, nouls({ 'follow-up-1:FAKE-1': 0.99, 'follow-up-1:FAKE-2': 0 }));
    expect((await security(repo)).code).toBe(EXIT_OK);
    expect(ticketsOf(repo.dir)).toHaveLength(SEEDED(repo.dir));
    expect(created(lastRun(repo.dir))).toEqual([]);
    expect(resultOf(lastRun(repo.dir)).skipped).toEqual([{ title: FIRST, duplicateOf: 'FAKE-1', confidence: 0.99 }]);
    const open = ticketsOf(repo.dir).find((ticket) => ticket.ticketKey === 'FAKE-1') as FakeTicket;
    expect(open.comments.at(-1)?.body).toContain(FIRST);
  });
}, 120_000);

test('four confirmed findings file two tickets and note the third and fourth', async () => {
  await withTempRepo(async (repo) => {
    const candidate = (n: number) => ({
      title: `Finding number ${n}`,
      file: 'src/shell/run.mjs',
      line: n,
      description: `Problem ${n}.`,
      trigger: `Input ${n}`,
      fix: 'Mend it.',
      severity: 'high',
    });
    const confirmed = {
      outcome: 'done',
      output: { confirmed: true, reason: 'reachable' },
      messages: ['Yes.'],
      turns: 1,
    };
    securityRepo(repo, (sail) => {
      seedHarness(sail, 'check-class#1', [
        {
          outcome: 'done',
          output: { candidates: [1, 2, 3, 4].map(candidate), checked: ['.sail'] },
          messages: ['Four.'],
          turns: 1,
        },
      ]);
      for (const n of [1, 2, 3, 4]) seedHarness(sail, `confirm-finding#${n}`, [confirmed]);
    });
    expect((await security(repo)).code).toBe(EXIT_OK);
    const dir = lastRun(repo.dir);
    expect(created(dir)).toHaveLength(2);
    expect(
      ticketsOf(repo.dir)
        .slice(-2)
        .map((ticket) => ticket.title),
    ).toEqual(['Finding number 1', 'Finding number 2']);
    expect(resultOf(dir).noted).toEqual([{ title: 'Finding number 3' }, { title: 'Finding number 4' }]);
  });
}, 120_000);

test('a run whose every ticket is refused fails and records no coverage, so the same areas are checked again', async () => {
  await withTempRepo(async (repo) => {
    securityRepo(repo);
    // The fake's tickets held by a live process: a list still reads them, a create can't change them.
    mkdirSync(join(repo.dir, '.sail-runs', 'fake'), { recursive: true });
    writeFileSync(join(repo.dir, '.sail-runs', 'fake', 'tickets.json.lock'), `${process.pid}\n`);
    expect((await security(repo)).code).toBe(EXIT_FAILED);
    const dir = lastRun(repo.dir);
    const filing = outputOf(dir, 'file-follow-ups#1') as { filed: unknown[]; failed: { title: string }[] };
    expect(filing.filed).toEqual([]);
    expect(filing.failed.map((each) => each.title)).toEqual([FIRST]);
    expect(keysOf(dir)).not.toContain('record-coverage#1');
    expect(existsSync(join(repo.dir, '.sail-runs', 'security-coverage.json'))).toBe(false);
    const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as { stopReason?: string };
    expect(summary.stopReason).toBe('workflow_failed');
  });
}, 120_000);

/** A repository whose `check-class#1` reports a finding per severity given, each confirmed, the rest as committed. */
function findingsRepo(repo: TempRepo, severities: string[], jev?: object): void {
  securityRepo(
    repo,
    (sail) => {
      seedHarness(sail, 'check-class#1', [
        {
          outcome: 'done',
          output: {
            candidates: severities.map((severity, index) => ({
              title: `Finding number ${index + 1}`,
              file: 'src/shell/run.mjs',
              line: index + 1,
              description: `Problem ${index + 1}.`,
              trigger: `Input ${index + 1}`,
              fix: 'Mend it.',
              severity,
            })),
            checked: ['.sail'],
          },
          messages: ['Some.'],
          turns: 1,
        },
      ]);
      const yes = { outcome: 'done', output: { confirmed: true, reason: 'reachable' }, messages: ['Yes.'], turns: 1 };
      for (const n of severities.keys()) seedHarness(sail, `confirm-finding#${n + 1}`, [yes]);
    },
    jev,
  );
}

test('findings of mixed severity are filed high first and the lower ones noted past the cap', async () => {
  await withTempRepo(async (repo) => {
    findingsRepo(repo, ['low', 'high', 'medium', 'high']);
    expect((await security(repo)).code).toBe(EXIT_OK);
    const dir = lastRun(repo.dir);
    expect(
      ticketsOf(repo.dir)
        .slice(-2)
        .map((ticket) => ticket.title),
    ).toEqual(['Finding number 2', 'Finding number 4']);
    expect(resultOf(dir).noted).toEqual([{ title: 'Finding number 3' }, { title: 'Finding number 1' }]);
  });
}, 120_000);

test('a finding Jev answers as the same work as an earlier one of the run is skipped as a duplicate of its ticket', async () => {
  await withTempRepo(async (repo) => {
    findingsRepo(
      repo,
      ['high', 'high'],
      nouls({
        'follow-up-1:FAKE-1': 0,
        'follow-up-1:FAKE-2': 0,
        'follow-up-2:FAKE-1': 0,
        'follow-up-2:FAKE-2': 0,
        'follow-up-2:follow-up-1': 0.99,
      }),
    );
    expect((await security(repo)).code).toBe(EXIT_OK);
    const dir = lastRun(repo.dir);
    expect(created(dir)).toHaveLength(1);
    const first = ticketsOf(repo.dir).at(-1) as FakeTicket;
    expect(first.title).toBe('Finding number 1');
    expect(resultOf(dir).skipped).toEqual([
      { title: 'Finding number 2', duplicateOf: first.ticketKey, confidence: 0.99 },
    ]);
  });
}, 120_000);
