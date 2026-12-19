// sail's own `review` workflow, end to end through the CLI on the fakes: `sail '#7' --workflow review` in a temporary repository that holds a copy of the repository's own `.sail/`, its ports all fake and, where a case seeds one, a fake Jev. The other parts are the `test/sail-review-*-run.test.ts` files, which share `test/helpers/own-review.ts`.
// This part covers landing: every merge is preceded by gate-files and a gate change is handed to a human instead, a check still red after its rerun goes to fix, a rejected merge merges the base in, and a base that conflicts or has moved is dealt with before the merge.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readEvents } from '../src/events/consumers/ndjson';
import {
  conventionsOf,
  editPullRequest,
  landing,
  moveBase,
  oneRound,
  pullRequest,
  review,
  seed,
  setUp,
} from './helpers/own-review';
import { withTempRepo } from './helpers/temp-repo';

test('a pull request that changes a gate file is handed to a human before any merge', async () => {
  await withTempRepo(async (repo) => {
    const answers = seed() as { answers: Record<string, unknown> };
    answers.answers['leak-3'] = { type: 'noul', noul: 0 };
    setUp(repo, answers, 'bunfig.toml');
    const { code, keys, dir } = await review(repo);
    expect(code).toBe(1);
    expect(keys.filter((key) => key.startsWith('merge#'))).toEqual([]);
    expect(keys.slice(-2)).toEqual(['gate-files#1', 'hand-over#1']);
    const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));
    expect(summary).toMatchObject({ status: 'failed', stopReason: 'workflow_failed' });
    expect(summary.handOver.reason).toContain('changes gate files: bunfig.toml');
    expect(summary.handOver.nextStep).toContain('factory');
    const pr = await pullRequest(repo);
    expect(pr.labels.includes('factory')).toBe(false);
    expect(pr.labels.includes('needs-human')).toBe(true);
    expect(pr.comments.at(-1)).toContain(
      'The review stopped: the pull request changes gate files: bunfig.toml; a person merges it',
    );
  });
}, 120_000);

test('a pull request that changes the gate-file guard is handed to a human before any merge', async () => {
  await withTempRepo(async (repo) => {
    const guard = 'packages/sail-workflows/stages/gate-files/gate-files.mjs';
    const answers = seed() as { answers: Record<string, unknown> };
    answers.answers['leak-3'] = { type: 'noul', noul: 0 };
    setUp(repo, answers, guard);
    const { code, keys } = await review(repo);
    expect(code).toBe(1);
    expect(keys.filter((key) => key.startsWith('merge#'))).toEqual([]);
    expect(keys.slice(-2)).toEqual(['gate-files#1', 'hand-over#1']);
    const pr = await pullRequest(repo);
    expect(pr.labels.includes('needs-human')).toBe(true);
    expect(pr.comments.at(-1)).toContain(guard);
  });
}, 120_000);

test("a pull request that changes the review's schemas is handed to a human before any merge", async () => {
  await withTempRepo(async (repo) => {
    const schemas = 'packages/sail-workflows/lib/review/schemas.ts';
    const answers = seed() as { answers: Record<string, unknown> };
    answers.answers['leak-3'] = { type: 'noul', noul: 0 };
    setUp(repo, answers, schemas);
    const { code, keys } = await review(repo);
    expect(code).toBe(1);
    expect(keys.filter((key) => key.startsWith('merge#'))).toEqual([]);
    expect(keys.slice(-2)).toEqual(['gate-files#1', 'hand-over#1']);
    const pr = await pullRequest(repo);
    expect(pr.labels.includes('needs-human')).toBe(true);
    expect(pr.comments.at(-1)).toContain(schemas);
  });
}, 120_000);

test('a check still red after its rerun goes to fix as a finding, then validate, push and merge again', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo, seed());
    oneRound(repo);
    editPullRequest(repo, {
      checks: [{ name: 'verify', statuses: ['failed', 'failed', 'passed'], log: '(fail) a timing test\n 1 fail' }],
    });
    const { code, stderr, keys, dir } = await review(repo);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });

    expect(keys.slice(keys.indexOf('merge#1') - 1, keys.indexOf('merge#1') + 1)).toEqual(['gate-files#1', 'merge#1']);
    expect(landing(keys)).toEqual([
      'merge#1',
      'sync-base#1',
      'fix#2',
      'validate#3',
      'push#2',
      'gate-files#2',
      'merge#2',
    ]);
    const findings = JSON.parse(
      readFileSync(
        join(dir, readdirSync(dir).find((name) => /^\d+-fix$/.test(name)) ?? '', 'call-2', 'in', 'findings.json'),
        'utf8',
      ),
    );
    expect(findings.findings).toEqual([
      {
        id: 'C2-1',
        source: 'checks',
        severity: 'high',
        file: '',
        title: 'Check verify fails',
        // The log holds a failing test, so merge leads it with what reproduces it, then keeps its tail.
        detail:
          'Failing tests:\n(file unknown): a timing test\n\n1 failing test:\n\n(fail) a timing test\n\n' +
          "The first ones, with their errors:\n\n\n(fail) a timing test\n\n 1 fail\n\nThe log's tail:\n" +
          '(fail) a timing test\n 1 fail',
      },
    ]);
    expect(readEvents(dir).filter((event) => event.type === 'codehost:checks_rerun')).toHaveLength(1);
    const pr = await pullRequest(repo);
    expect(pr.comments.at(-1)).toBe(
      '## sail review\n\nMerged after the review:\n\n- reran verify once: still red\n- fixed the failed checks verify in 3 commits\n',
    );
  });
}, 120_000);

test('a merge the host rejects after the base moved merges the base in, then validate, push and merge again', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo, seed());
    oneRound(repo);
    const moved = moveBase(repo, 'other.txt', 'from the base\n');
    editPullRequest(repo, { merges: ['rejected', 'merged'] });
    const { code, stderr, keys } = await review(repo);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });

    expect(landing(keys)).toEqual(['merge#1', 'sync-base#1', 'validate#3', 'push#2', 'gate-files#2', 'merge#2']);
    const pr = await pullRequest(repo);
    expect(repo.git('log', '-1', '--format=%P', pr.headSha).trim().split(' ')).toContain(moved);
    expect(pr.comments.at(-1)).toBe('## sail review\n\nMerged after the review:\n\n- merged the base in\n');
  });
}, 120_000);

test('a base that conflicts is caught before any check is read and goes to resolve-conflicts, and a head still conflicting after it is caught again by the next merge', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo, seed());
    oneRound(repo);
    moveBase(repo, 'notes.txt', 'the base wrote here\n');
    // The fake agent answers that it resolved the conflict without touching the workspace, so the head never takes
    // the base: each merge's probe finds the conflict, with no rejection by the host, until the passes run out.
    const { code, keys, dir } = await review(repo);
    expect(code).not.toBe(0);

    expect(landing(keys)).toEqual([
      'merge#1',
      'sync-base#1',
      'resolve-conflicts#1',
      'validate#3',
      'push#2',
      'gate-files#2',
      'merge#2',
      'sync-base#2',
      'resolve-conflicts#2',
      'validate#4',
      'push#3',
      'gate-files#3',
      'merge#3',
    ]);
    expect(readEvents(dir).filter((event) => event.type === 'codehost:checks')).toEqual([]);
    expect(conventionsOf(dir, 'resolve-conflicts#1')).toEqual(['AGENTS.md', 'CONTEXT.md']);
    expect((await pullRequest(repo)).comments.at(-1)).toBe(
      '## sail review\n\nNot merged: it conflicts with its base in notes.txt\n\nBefore that, the review:\n\n- merged the base in, resolving conflicts in notes.txt\n- merged the base in, resolving conflicts in notes.txt\n\nThe `factory` label is off and `needs-human` is on: this pull request needs a human.\n',
    );
  });
}, 120_000);

test('a red check whose base has moved merges the base in before the fix, so the fix is pushed on the current base', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo, seed());
    oneRound(repo);
    const moved = moveBase(repo, 'other.txt', 'from the base\n');
    // The push moves the head, so the fake's checks start again and stay red: the passes run out after the first.
    editPullRequest(repo, { checks: [{ name: 'verify', statuses: ['failed'], log: 'boom' }] });
    const { code, keys } = await review(repo);
    expect(code).not.toBe(0);

    expect(landing(keys).slice(0, 7)).toEqual([
      'merge#1',
      'sync-base#1',
      'fix#2',
      'validate#3',
      'push#2',
      'gate-files#2',
      'merge#2',
    ]);
    const pr = await pullRequest(repo);
    expect(repo.git('log', '-1', '--format=%P', pr.headSha).trim().split(' ')).toContain(moved);
    expect(pr.comments.at(-1)).toContain(
      '- reran verify once: still red\n- merged the base in\n- fixed the failed checks verify in 3 commits\n',
    );
  });
}, 120_000);
