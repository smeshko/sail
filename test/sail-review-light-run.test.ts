// sail's own `review-light` workflow, end to end through the CLI on the fakes: `sail '#7' --workflow review-light` in a
// temporary repository that holds a copy of the repository's own `.sail/`, with fake pull request #7 labelled
// `review-light`. It covers the light review's route (the prose check, one reviewer, no demonstration, the shared fix and
// landing loops) and its two ways out before a merge: a reroute to the full review and a hand-over to a person. The
// shared setup is `test/helpers/own-review.ts`.
import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readStatus } from '../src/engine/run-dir';
import { readEvents } from '../src/events/consumers/ndjson';
import { editPullRequest, judgeSeed, oneRound, pullRequest, review, seedValidate, setUp } from './helpers/own-review';
import type { TempRepo } from './helpers/temp-repo';
import { withTempRepo } from './helpers/temp-repo';

const LIGHT = 'review-light';
/** The light review's command line, its `--workflow` named as literals so the test selector reads which workflow it runs. */
const LIGHT_RUN = ['#7', '--workflow', 'review-light'];

/** The light review's seed for pull request #7: labelled `review-light`, and every finding the default judge decides dropped. */
function prepare(repo: TempRepo, gateFile?: string, verdicts: Record<string, 'fix' | 'drop'> = {}): void {
  setUp(repo, undefined, gateFile);
  editPullRequest(repo, { labels: [LIGHT] });
  seedValidate(repo, [null, null]);
  judgeSeed(repo, verdicts);
}

const NOT_PROSE = { ok: false, paths: ['README.md', 'src/a.ts'], outside: ['src/a.ts'] };

/** Seeds the `prose-changes` reports, one per call. */
function seedProse(repo: TempRepo, reports: { exit: number; output: unknown }[]): void {
  writeFileSync(join(repo.dir, '.sail', 'fake', 'scripts', 'prose-changes.json'), JSON.stringify(reports));
}

const PASSING = { exit: 0, output: { ok: true, paths: ['README.md'], outside: [] } };
const FAILING = { exit: 1, output: NOT_PROSE };

test('a prose-only pull request is merged by the conventions reviewer and the judge alone', async () => {
  await withTempRepo(async (repo) => {
    prepare(repo);
    const { code, stderr, keys, dir } = await review(repo, LIGHT);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(keys.slice(0, 2)).toEqual(['intake#1', 'prose-changes#1']);
    const group = ['validate#1', 'leak-check#1', 'review-conventions#1'];
    expect(keys.slice(2, 5).sort()).toEqual(['commits#1', 'criteria#1', 'requirements#1']);
    expect([...keys.slice(5, 8)].sort()).toEqual([...group].sort());
    expect(keys.slice(8)).toEqual([
      'jev-triage#1',
      'judge#1',
      'push#1',
      'replay-changes#1',
      'report#1',
      'prose-changes#2',
      'gate-files#1',
      'merge#1',
    ]);
    for (const absent of [
      'demonstrate#1',
      'review-requirements#1',
      'review-architecture#1',
      'review-bugs#1',
      'review-tests#1',
    ]) {
      expect(keys).not.toContain(absent);
    }
    expect(readEvents(dir).some((event) => event.type === 'codehost:merged')).toBe(true);
    // The report's comment says what the run's agent sessions cost up to it: the fake harness's own session costs, summed.
    const comments = (await pullRequest(repo)).comments;
    expect(comments.some((body) => /cost \$\d+\.\d\d up to this report/.test(body))).toBe(true);
    const { stages } = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    const roster = Object.keys(stages);
    expect(roster).toEqual(expect.arrayContaining(['prose-changes', 'reroute', 'review-conventions', 'judge']));
    expect(roster).not.toContain('demonstrate');
  });
}, 120_000);

test('a pull request that changes a file that is not prose is rerouted before validation, and the run completes', async () => {
  await withTempRepo(async (repo) => {
    prepare(repo);
    seedProse(repo, [FAILING]);
    const { code, stderr, keys, dir } = await review(repo, LIGHT);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(keys).toEqual(['intake#1', 'prose-changes#1', 'reroute#1']);
    const pr = await pullRequest(repo);
    expect(pr.labels).toContain('factory');
    expect(pr.labels).not.toContain(LIGHT);
    expect(pr.comments.at(-1)).toContain('`src/a.ts`');
    const events = readEvents(dir);
    expect(events.some((event) => event.type === 'codehost:merged')).toBe(false);
    expect((events.find((event) => event.type === 'run:end') as { status?: string } | undefined)?.status).toBe(
      'completed',
    );
  });
}, 120_000);

test('a reroute whose label swap fails does not end the run completed', async () => {
  await withTempRepo(async (repo) => {
    prepare(repo);
    seedProse(repo, [FAILING]);
    const prs = join(repo.dir, '.sail', 'fake', 'prs.json');
    const world = JSON.parse(readFileSync(prs, 'utf8'));
    writeFileSync(prs, JSON.stringify({ ...world, unavailable: { addLabel: 1 } }));
    const { code, keys, dir } = await review(repo, LIGHT);
    expect(code).not.toBe(0);
    expect(keys).not.toContain('reroute#1');
    expect(readStatus(dir)).toMatchObject({ status: 'suspended', stopReason: 'port_unavailable' });
  });
}, 120_000);

test('a head that stops being prose-only after the review is rerouted before merge, with nothing merged', async () => {
  await withTempRepo(async (repo) => {
    prepare(repo);
    seedProse(repo, [PASSING, FAILING]);
    const { code, keys, dir } = await review(repo, LIGHT);
    expect(code).toBe(0);
    expect(keys.slice(-3)).toEqual(['report#1', 'prose-changes#2', 'reroute#1']);
    expect(keys.filter((key) => key.startsWith('merge#') || key === 'gate-files#1')).toEqual([]);
    expect(readEvents(dir).some((event) => event.type === 'codehost:merged')).toBe(false);
    const pr = await pullRequest(repo);
    expect(pr.labels).toContain('factory');
    expect(pr.labels).not.toContain(LIGHT);
  });
}, 120_000);

test('a pull request that changes a gate file is handed to a person before any merge', async () => {
  await withTempRepo(async (repo) => {
    prepare(repo, 'bunfig.toml');
    const { code, keys, dir } = await review(repo, LIGHT);
    expect(code).toBe(1);
    expect(keys.filter((key) => key.startsWith('merge#'))).toEqual([]);
    expect(keys.slice(-2)).toEqual(['gate-files#1', 'hand-over#1']);
    const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));
    expect(summary.handOver.reason).toContain('bunfig.toml');
    expect(summary.handOver.nextStep).toContain(LIGHT);
    const pr = await pullRequest(repo);
    expect(pr.labels).toContain('needs-human');
    expect(pr.labels).not.toContain(LIGHT);
    expect(pr.comments.at(-1)).toContain('bunfig.toml');
  });
}, 120_000);

test('a pull request labelled only factory is refused by the light review', async () => {
  await withTempRepo(async (repo) => {
    prepare(repo);
    editPullRequest(repo, { labels: ['factory'] });
    const { code } = await (await import('./helpers/run-captured')).runCaptured(LIGHT_RUN, repo.dir, {
      env: repo.env,
    });
    expect(code).toBe(3);
  });
}, 120_000);

test('a validation failure goes through one fix round, then the light review merges', async () => {
  await withTempRepo(async (repo) => {
    prepare(repo, undefined, { V1: 'fix' });
    seedValidate(repo, ['a failing test', null]);
    oneRound(repo);
    const { code, stderr, keys } = await review(repo, LIGHT);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(keys.filter((key) => /^(fix|jev-fix|check-fix)#/.test(key))).toEqual(['fix#1', 'jev-fix#1', 'check-fix#1']);
    expect(keys).toContain('merge#1');
    expect(keys.filter((key) => key.startsWith('review-'))).toEqual(['review-conventions#1']);
  });
}, 120_000);

const HOTFIX_FAILING = {
  exit: 1,
  output: {
    ok: false,
    paths: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts'],
    files: 4,
    lines: 40,
    missed: ['at most 3 files outside tests: it changes 4'],
  },
};

/** Seeds the `hotfix-changes` reports, one per call. */
function seedHotfix(repo: TempRepo, reports: { exit: number; output: unknown }[]): void {
  writeFileSync(join(repo.dir, '.sail', 'fake', 'scripts', 'hotfix-changes.json'), JSON.stringify(reports));
}

/** Seeds the bugs reviewer, which a hotfix gets and a prose change doesn't, with a clean review. */
function seedCleanBugs(repo: TempRepo): void {
  const path = join(repo.dir, '.sail', 'fake', 'harness.json');
  const seeds = JSON.parse(readFileSync(path, 'utf8'));
  const output = { summary: 'The fix holds.', coverage: [{ what: 'the fix', how: 'traced', status: 'holds' }] };
  seeds['review-bugs'] = [{ outcome: 'done', output: { ...output, findings: [] } }];
  writeFileSync(path, JSON.stringify(seeds));
}

test('a pull request labelled review-light and HotFix runs hotfix-changes before review and before merge, and never prose-changes', async () => {
  await withTempRepo(async (repo) => {
    prepare(repo);
    editPullRequest(repo, { labels: [LIGHT, 'HotFix'] });
    seedCleanBugs(repo);
    const { code, stderr, keys, dir } = await review(repo, LIGHT);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(keys.slice(0, 2)).toEqual(['intake#1', 'hotfix-changes#1']);
    expect(keys.slice(-3)).toEqual(['hotfix-changes#2', 'gate-files#1', 'merge#1']);
    expect(keys.some((key) => key.startsWith('prose-changes'))).toBe(false);
    // A hotfix changes code, so the bugs reviewer reads it beside the conventions one; a prose change gets the latter alone.
    expect(keys.filter((key) => key.startsWith('review-')).sort()).toEqual(['review-bugs#1', 'review-conventions#1']);
    expect(readEvents(dir).some((event) => event.type === 'codehost:merged')).toBe(true);
  });
}, 120_000);

test('a hotfix that misses the ship criteria is rerouted with a comment naming them, not the prose sentence', async () => {
  await withTempRepo(async (repo) => {
    prepare(repo);
    editPullRequest(repo, { labels: [LIGHT, 'hotfix'] });
    seedHotfix(repo, [HOTFIX_FAILING]);
    const { code, keys, dir } = await review(repo, LIGHT);
    expect(code).toBe(0);
    expect(keys).toEqual(['intake#1', 'hotfix-changes#1', 'reroute#1']);
    const pr = await pullRequest(repo);
    expect(pr.labels).toContain('factory');
    expect(pr.labels).not.toContain(LIGHT);
    expect(pr.comments.at(-1)).toContain('at most 3 files outside tests: it changes 4');
    expect(pr.comments.at(-1)).not.toContain('not prose');
    expect(readEvents(dir).some((event) => event.type === 'codehost:merged')).toBe(false);
  });
}, 120_000);

test('a hotfix that stops meeting the ship criteria after the review is rerouted before merge', async () => {
  await withTempRepo(async (repo) => {
    prepare(repo);
    editPullRequest(repo, { labels: [LIGHT, 'hotfix'] });
    seedCleanBugs(repo);
    seedHotfix(repo, [
      { exit: 0, output: { ok: true, paths: ['src/a.ts'], files: 1, lines: 3, missed: [] } },
      HOTFIX_FAILING,
    ]);
    const { keys } = await review(repo, LIGHT);
    expect(keys.slice(-2)).toEqual(['hotfix-changes#2', 'reroute#1']);
    expect(keys.filter((key) => key.startsWith('merge#'))).toEqual([]);
  });
}, 120_000);

test('a pull request without the hotfix label runs prose-changes and no hotfix-changes, and its reroute says not prose', async () => {
  await withTempRepo(async (repo) => {
    prepare(repo);
    seedProse(repo, [FAILING]);
    const { keys } = await review(repo, LIGHT);
    expect(keys).toEqual(['intake#1', 'prose-changes#1', 'reroute#1']);
    expect((await pullRequest(repo)).comments.at(-1)).toContain('not prose');
  });
}, 120_000);
