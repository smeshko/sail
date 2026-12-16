// sail's own `hotfix` workflow, end to end through the CLI on the fakes: `sail FAKE-2 --workflow hotfix` in a temporary
// repository that holds a copy of the repository's own `.sail/`, its ports all fake. FAKE-2 is patched to carry the
// `hotfix` label, which designates it for the workflow.
import { expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_FAILED, EXIT_OK, EXIT_REFUSED } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { patchTicket, seedHarness } from './helpers/fixture';
import { fakeTicket, onlyRun, writeOwnSail } from './helpers/own-sail';
import { runCaptured } from './helpers/run-captured';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

/** A repository with FAKE-2 labelled `hotfix`, and the scripted answers `seed` replaces. */
function hotfixRepo(repo: TempRepo, seed?: (sail: string) => void): void {
  const sail = writeOwnSail(repo);
  patchTicket(sail, 'FAKE-2', { labels: ['hotfix'] });
  seed?.(sail);
  repo.git('add', '.sail');
  repo.git('commit', '-q', '-m', 'seed');
}

async function hotfix(repo: TempRepo, source = 'FAKE-2') {
  const { code, stderr } = await runCaptured([source, '--workflow', 'hotfix'], repo.dir, { env: repo.env });
  return { code, stderr };
}

const keysOf = (dir: string) => readJournal(dir).entries.map((entry) => entry.key);
const lastComment = (repoDir: string) => fakeTicket(repoDir, 'FAKE-2').comments.at(-1)?.body ?? '';
const seedScript = (sail: string, stage: string, reports: unknown[]) =>
  writeFileSync(join(sail, 'fake', 'scripts', `${stage}.json`), JSON.stringify(reports));

interface OpenedPr {
  body: string;
  title: string;
  labels: string[];
  draft: boolean;
}
const openedPrs = (repoDir: string) =>
  (
    JSON.parse(readFileSync(join(repoDir, '.sail-runs', 'fake', 'prs.json'), 'utf8')) as {
      pullRequests: OpenedPr[];
    }
  ).pullRequests.filter((pr) => pr.body.includes('Closes FAKE-2'));

const MISS = {
  exit: 1,
  output: {
    ok: false,
    paths: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'],
    files: 4,
    lines: 40,
    missed: ['at most 3 files outside tests: it changes 4'],
  },
};
const cause = (what: string) => ({ what, where: 'src/a.ts:1', evidence: 'the line' });

/** A draft with no label, and FAKE-2 handed over: needs-human on, hotfix off, still in review. Returns the comment. */
function expectDraft(repo: TempRepo): string {
  const [pr, ...others] = openedPrs(repo.dir);
  expect(others).toEqual([]);
  expect(pr?.draft).toBe(true);
  expect(pr?.labels).toEqual([]);
  const ticket = fakeTicket(repo.dir, 'FAKE-2');
  expect(ticket.labels).toContain('needs-human');
  expect(ticket.labels).not.toContain('hotfix');
  expect(ticket.state.type).not.toBe('unstarted');
  return lastComment(repo.dir);
}

test('a hotfix run on the committed seeds scouts, builds twice, checks the criteria, and opens a pull request for the light review', async () => {
  await withTempRepo(async (repo) => {
    hotfixRepo(repo);
    expect(await hotfix(repo)).toEqual({ code: EXIT_OK, stderr: '' });
    expect(keysOf(onlyRun(repo.dir))).toEqual([
      'intake#1',
      'scout#1',
      'build#1',
      'validate#1',
      'build#2',
      'validate#2',
      'ship-criteria#1',
      'proving-test#1',
      'open#1',
    ]);
    const opened = openedPrs(repo.dir);
    expect(opened).toHaveLength(1);
    expect(opened[0]?.draft).toBe(false);
    expect(opened[0]?.labels).toEqual(['review-light', 'hotfix']);
    expect(opened[0]?.title).toBe('fix(cli): count the last call in the cost total (FAKE-2)');
  });
}, 120_000);

test('a ship-criteria miss ends as a draft with no label, and the ticket names the miss and the draft', async () => {
  await withTempRepo(async (repo) => {
    hotfixRepo(repo, (sail) => seedScript(sail, 'ship-criteria', [MISS]));
    expect(await hotfix(repo)).toEqual({ code: EXIT_OK, stderr: '' });
    expect(keysOf(onlyRun(repo.dir)).slice(-3)).toEqual(['proving-test#1', 'open#1', 'hand-over-ticket#1']);
    const comment = expectDraft(repo);
    expect(comment).toContain('at most 3 files outside tests: it changes 4');
    expect(comment).toContain('fake://codehost/');
  });
}, 120_000);

test('a scout that names two causes still builds and ends as a draft saying the scout named 2', async () => {
  await withTempRepo(async (repo) => {
    hotfixRepo(repo, (sail) =>
      seedHarness(sail, 'scout', [
        { outcome: 'done', output: { causes: [cause('one'), cause('two')] }, messages: [], turns: 1 },
      ]),
    );
    expect(await hotfix(repo)).toEqual({ code: EXIT_OK, stderr: '' });
    expect(keysOf(onlyRun(repo.dir))).toContain('build#1');
    expect(expectDraft(repo)).toContain('one likely cause with evidence: the scout named 2');
  });
}, 120_000);

test('a proving-test miss ends as a draft saying a test in the change fails without the fix', async () => {
  await withTempRepo(async (repo) => {
    hotfixRepo(repo, (sail) =>
      seedScript(sail, 'proving-test', [
        {
          exit: 1,
          output: { ok: false, tests: ['test/fix.test.ts'], reason: 'the changed tests pass without the fix' },
        },
      ]),
    );
    expect(await hotfix(repo)).toEqual({ code: EXIT_OK, stderr: '' });
    expect(expectDraft(repo)).toContain(
      'a test in the change fails without the fix: the changed tests pass without the fix',
    );
  });
}, 120_000);

test('a validation that fails on both passes ends as a draft saying validate passes: it still fails after 2 passes', async () => {
  await withTempRepo(async (repo) => {
    const fail = {
      exit: 1,
      output: { ok: false, uncommitted: [], verify: { ok: false, exitCode: 1, tail: 'one failing test' } },
    };
    hotfixRepo(repo, (sail) => seedScript(sail, 'validate', [fail, fail]));
    expect(await hotfix(repo)).toEqual({ code: EXIT_OK, stderr: '' });
    expect(keysOf(onlyRun(repo.dir))).toContain('validate#2');
    expect(expectDraft(repo)).toContain('validate passes: it still fails after 2 passes');
  });
}, 120_000);

test('a scout that ends blocked hands the ticket over and fails the run with no open call', async () => {
  await withTempRepo(async (repo) => {
    hotfixRepo(repo, (sail) =>
      seedHarness(sail, 'scout', [{ outcome: 'blocked', reason: 'no cause found', messages: [], turns: 1 }]),
    );
    expect((await hotfix(repo)).code).toBe(EXIT_FAILED);
    expect(keysOf(onlyRun(repo.dir))).toEqual(['intake#1', 'scout#1', 'hand-over-ticket#1']);
    expect(lastComment(repo.dir)).toContain('scout blocked: no cause found');
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toContain('needs-human');
  });
}, 120_000);

test('a build that ends blocked hands the ticket over and fails the run with no open call', async () => {
  await withTempRepo(async (repo) => {
    hotfixRepo(repo, (sail) =>
      seedHarness(sail, 'build', [{ outcome: 'blocked', reason: 'no safe fix', messages: [], turns: 1 }]),
    );
    expect((await hotfix(repo)).code).toBe(EXIT_FAILED);
    expect(keysOf(onlyRun(repo.dir))).toEqual(['intake#1', 'scout#1', 'build#1', 'hand-over-ticket#1']);
    expect(lastComment(repo.dir)).toContain('build blocked: no safe fix');
  });
}, 120_000);

test('a ticket without the hotfix label is refused with exit code 3 and no run directory', async () => {
  await withTempRepo(async (repo) => {
    hotfixRepo(repo);
    expect((await hotfix(repo, 'FAKE-1')).code).toBe(EXIT_REFUSED);
    const runs = join(repo.dir, '.sail-runs');
    const made = existsSync(runs)
      ? readdirSync(runs).filter((n) => n !== 'fake' && n !== 'queue' && n !== 'watcher')
      : [];
    expect(made).toEqual([]);
  });
}, 120_000);

test("a hotfix run's roster names scout, build, ship-criteria, proving-test, validate and open, and no plan", async () => {
  await withTempRepo(async (repo) => {
    hotfixRepo(repo);
    await hotfix(repo);
    const header = JSON.parse(readFileSync(join(onlyRun(repo.dir), 'run.json'), 'utf8')) as {
      stages: Record<string, unknown>;
    };
    const names = Object.keys(header.stages);
    for (const name of ['scout', 'build', 'ship-criteria', 'proving-test', 'validate', 'open']) {
      expect(names).toContain(name);
    }
    expect(names).not.toContain('plan');
    expect(names).not.toContain('load-plan');
  });
}, 120_000);
