// sail's own `review` workflow, end to end through the CLI on the fakes: `sail '#7' --workflow review` in a temporary repository that holds a copy of the repository's own `.sail/`, its ports all fake and, where a case seeds one, a fake Jev. The other parts are the `test/sail-review-*-run.test.ts` files, which share `test/helpers/own-review.ts`.
// This part covers landing after fix rounds: landing has three merges of its own, whatever the fix rounds used.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readEvents } from '../src/events/consumers/ndjson';
import { seedHarness } from './helpers/fixture';
import { editPullRequest, landing, moveBase, oneRound, pullRequest, review, seed, setUp } from './helpers/own-review';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

/** Seeds `check-fix#2` as `check-fix#1` is, so `R2` stays open after round 2 and the default answer resolves it in round 3. */
function threeRounds(repo: TempRepo): void {
  const sail = join(repo.dir, '.sail');
  const seeds = JSON.parse(readFileSync(join(sail, 'fake', 'harness.json'), 'utf8'));
  seedHarness(sail, 'check-fix#2', seeds['check-fix#1']);
}

/** The landing of two review rounds whose checks stay red: a fix for each of the first two merges, the third merge last. */
const TWO_LANDING_FIXES = [
  'merge#1',
  'sync-base#1',
  'fix#3',
  'validate#4',
  'push#2',
  'gate-files#2',
  'merge#2',
  'sync-base#2',
  'fix#4',
  'validate#5',
  'push#3',
  'gate-files#3',
  'merge#3',
];

test('after three fix rounds, a merge the host rejects for a moved base merges the base in, validates, pushes and lands', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    threeRounds(repo);
    const moved = moveBase(repo, 'other.txt', 'from the base\n');
    editPullRequest(repo, { merges: ['rejected', 'merged'] });
    const { code, stderr, keys, dir } = await review(repo);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });

    expect(keys.filter((key) => key.startsWith('fix#'))).toEqual(['fix#1', 'fix#2', 'fix#3']);
    expect(landing(keys)).toEqual(['merge#1', 'sync-base#1', 'validate#5', 'push#2', 'gate-files#2', 'merge#2']);
    const pr = await pullRequest(repo);
    expect(repo.git('log', '-1', '--format=%P', pr.headSha).trim().split(' ')).toContain(moved);
    expect(pr.comments.at(-1)).toBe('## sail review\n\nMerged after the review:\n\n- merged the base in\n');
    const iterations = readEvents(dir).filter(
      (event) => event.type === 'loop:iteration' && (event as { loop?: string }).loop === 'land',
    );
    expect(iterations.length).toBeGreaterThan(0);
    for (const event of iterations) expect(event).toMatchObject({ max: 3 });
  });
}, 120_000);

test('after three fix rounds, a base that conflicts goes to sync-base and resolve-conflicts, and the third merge hands the pull request to a human', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    threeRounds(repo);
    moveBase(repo, 'notes.txt', 'the base wrote here\n');
    const { code, keys, dir } = await review(repo);
    expect(code).not.toBe(0);

    expect(landing(keys)).toEqual([
      'merge#1',
      'sync-base#1',
      'resolve-conflicts#1',
      'validate#5',
      'push#2',
      'gate-files#2',
      'merge#2',
      'sync-base#2',
      'resolve-conflicts#2',
      'validate#6',
      'push#3',
      'gate-files#3',
      'merge#3',
    ]);
    const pr = await pullRequest(repo);
    expect(pr.labels).toContain('needs-human');
    expect(pr.labels).not.toContain('factory');
    expect(pr.comments.at(-1)).toStartWith('## sail review\n\nNot merged: it conflicts with its base in notes.txt');
    const exit = readEvents(dir).find(
      (event) => event.type === 'loop:exit' && (event as { loop?: string }).loop === 'land',
    );
    expect((exit as { reason?: string } | undefined)?.reason).not.toBe('exceeded');
  });
}, 240_000);

/** The findings the `fix` stage's call `call` was handed. */
function fixFindings(dir: string, call: number): { id: string }[] {
  const folder = readdirSync(dir).find((name) => /^\d+-fix$/.test(name)) ?? '';
  return JSON.parse(readFileSync(join(dir, folder, `call-${call}`, 'in', 'findings.json'), 'utf8')).findings;
}

test('after two fix rounds, checks red through two merges are fixed twice and the third merge lands', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    editPullRequest(repo, {
      checks: [{ name: 'verify', statuses: ['failed', 'failed', 'failed', 'failed', 'passed'], log: 'boom' }],
    });
    const { code, keys, dir } = await review(repo);
    expect(code).toBe(0);

    expect(keys.filter((key) => key.startsWith('fix#'))).toEqual(['fix#1', 'fix#2', 'fix#3', 'fix#4']);
    expect(landing(keys)).toEqual(TWO_LANDING_FIXES);
    expect(fixFindings(dir, 3).map((each) => each.id)).toEqual(['C2-1']);
    expect(fixFindings(dir, 4).map((each) => each.id)).toEqual(['C3-1']);
  });
}, 120_000);

test('landing has three merges of its own: after two review rounds, two fixes for the failed checks, then the third merge fails and hands the pull request to a human', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    editPullRequest(repo, { checks: [{ name: 'verify', statuses: ['failed'], log: 'boom' }] });
    const { code, keys } = await review(repo);
    expect(code).not.toBe(0);

    expect(keys.filter((key) => key.startsWith('fix#'))).toEqual(['fix#1', 'fix#2', 'fix#3', 'fix#4']);
    expect(landing(keys)).toEqual(TWO_LANDING_FIXES);
    const pr = await pullRequest(repo);
    expect(pr.labels).not.toContain('factory');
    expect(pr.labels).toContain('needs-human');
    expect(pr.comments.at(-1)).toBe(
      '## sail review\n\nNot merged: checks failed: verify\n\nBefore that, the review:\n\n- reran verify once: still red\n- fixed the failed checks verify in 3 commits\n- reran verify once: still red\n- fixed the failed checks verify in 3 commits\n- reran verify once\n\nThe `factory` label is off and `needs-human` is on: this pull request needs a human.\n',
    );
  });
}, 120_000);

test('a fix that blocks while landing blocks the next merge, which comments why, takes the label off and fails', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo, seed());
    oneRound(repo);
    editPullRequest(repo, { checks: [{ name: 'verify', statuses: ['failed'], log: 'boom' }] });
    const harness = join(repo.dir, '.sail', 'fake', 'harness.json');
    const script = JSON.parse(readFileSync(harness, 'utf8'));
    script['fix#2'] = [{ outcome: 'blocked', reason: 'the failure is in another package', messages: [], turns: 3 }];
    writeFileSync(harness, JSON.stringify(script));
    const { code, keys } = await review(repo);
    expect(code).not.toBe(0);

    expect(landing(keys)).toEqual(['merge#1', 'sync-base#1', 'fix#2', 'gate-files#2', 'merge#2']);
    const pr = await pullRequest(repo);
    expect(pr.labels).not.toContain('factory');
    expect(pr.comments.at(-1)).toStartWith(
      '## sail review\n\nNot merged: fix blocked: the failure is in another package\n',
    );
  });
}, 120_000);
