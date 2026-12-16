// sail's own `security` workflow, end to end through the CLI on the fakes: `sail run --workflow security` in a
// temporary repository that holds a copy of the repository's own `.sail/` and a small tree with a seeded
// vulnerability (test/fixtures/security/repo/), so its areas are `.sail`, `src/render` and `src/shell`. The agents are
// scripted by .sail/fake/harness.json: `check-class#1` reports two candidates, every other class none, and
// `confirm-finding#1` confirms the first while `#2` rejects the second.
import { expect, test } from 'bun:test';
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_FAILED, EXIT_OK } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { seedHarness } from './helpers/fixture';
import { writeOwnSail } from './helpers/own-sail';
import { sail } from './helpers/sail-process';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

const TREE = join(import.meta.dir, 'fixtures', 'security', 'repo');
const FIRST = 'The shell runner passes its argument into a shell command line';
const SECOND = 'The page renderer builds markup from its title';
const CLASSES = ['untrusted-input', 'injection', 'permissions', 'secrets', 'new-hosts', 'dependencies'];

/** A repository holding the repository's own `.sail/` and the fixture tree, committed, after `seed` changed the seeds. */
function securityRepo(repo: TempRepo, seed?: (sail: string) => void): string {
  const sail = writeOwnSail(repo);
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
    expect(keys.slice(10)).toEqual(['record-coverage#1']);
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
