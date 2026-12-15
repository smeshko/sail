// sail's own `review` workflow, end to end through the CLI on the fakes: `sail '#7' --workflow review` in a temporary repository that holds a copy of the repository's own `.sail/`, its ports all fake and, where a case seeds one, a fake Jev. The other parts are the `test/sail-review-*-run.test.ts` files, which share `test/helpers/own-review.ts`.
// This part covers when the fix loop goes on or ends: a fix pass that commits nothing and leaves the same findings open ends the fix loop early, a fix pass starts only for a finding, and a reviewer's low finding never reaches triage or the judge.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readEvents } from '../src/events/consumers/ndjson';
import type { Summary } from '../src/events/summary';
import { seedHarness } from './helpers/fixture';
import { callInput, judgeSeed, pullRequest, review, seedValidate, setUp } from './helpers/own-review';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

/** Seeds `fix#2` as the default fix answer with no commit and no description rewrite. */
function idleSecondFix(repo: TempRepo) {
  const sail = join(repo.dir, '.sail');
  const seeds = JSON.parse(readFileSync(join(sail, 'fake', 'harness.json'), 'utf8'));
  seedHarness(sail, 'fix#2', [
    {
      ...seeds.fix[0],
      output: { fixes: seeds.fix[0].output.fixes.map((each: object) => ({ ...each, commit: null })), body: null },
    },
  ]);
  return seeds;
}

test('a fix pass that commits nothing and leaves the same finding open ends the fix loop, and the review hands the pull request to a human', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const seeds = idleSecondFix(repo);
    seedHarness(join(repo.dir, '.sail'), 'check-fix#2', seeds['check-fix#1']);
    const { code, keys, dir } = await review(repo);
    expect(code).not.toBe(0);

    expect(keys.filter((key) => key.startsWith('fix#'))).toEqual(['fix#1', 'fix#2']);
    expect(keys).not.toContain('merge#1');
    expect(
      readEvents(dir).find((event) => event.type === 'loop:exit' && (event as { loop?: string }).loop === 'fix'),
    ).toMatchObject({
      iterations: 2,
      reason: 'break',
    });
    const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as Summary;
    expect(summary.loops?.fix?.iterations).toBe(2);
    const pr = await pullRequest(repo);
    expect(pr.labels).toContain('needs-human');
    expect(pr.labels).not.toContain('factory');
    const comment = pr.comments.at(-1) ?? '';
    expect(comment).toStartWith('## sail review\n\n1 finding still open after 2 fix rounds');
    expect(comment).toContain('- Round 2: 0 commits');
    expect(comment).toContain('### Still open\n\n- R2: ');
  });
}, 120_000);

test('a fix pass that commits nothing but leaves a different finding open gets the next pass', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const seeds = idleSecondFix(repo);
    const both = structuredClone(seeds['check-fix#1']);
    both[0].output.items = both[0].output.items.map((each: { finding: string }) =>
      each.finding === 'D1' ? { ...each, resolved: false } : each,
    );
    seedHarness(join(repo.dir, '.sail'), 'check-fix#2', both);
    seedHarness(join(repo.dir, '.sail'), 'check-fix#3', both);
    const { code, keys } = await review(repo);
    expect(code).not.toBe(0);

    expect(keys.filter((key) => key.startsWith('fix#'))).toEqual(['fix#1', 'fix#2', 'fix#3']);
  });
}, 120_000);

test('a fix pass that lists no commit but leaves a different validation failure gets the next pass', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const seeds = idleSecondFix(repo);
    seedHarness(join(repo.dir, '.sail'), 'check-fix#2', seeds['check-fix#1']);
    seedHarness(join(repo.dir, '.sail'), 'check-fix#3', seeds['check-fix#1']);
    seedValidate(repo, ['a zero total', 'a zero total', 'a rounded total']);
    const { code, keys } = await review(repo);
    expect(code).not.toBe(0);

    expect(keys.filter((key) => key.startsWith('fix#'))).toEqual(['fix#1', 'fix#2', 'fix#3']);
  });
}, 120_000);

test('a fix pass that commits nothing but leaves validation failing where it passed gets the next pass', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const seeds = idleSecondFix(repo);
    seedHarness(join(repo.dir, '.sail'), 'check-fix#2', seeds['check-fix#1']);
    seedHarness(join(repo.dir, '.sail'), 'check-fix#3', seeds['check-fix#1']);
    seedValidate(repo, ['a zero total', null, 'a zero total']);
    const { code, keys } = await review(repo);
    expect(code).not.toBe(0);

    expect(keys.filter((key) => key.startsWith('fix#'))).toEqual(['fix#1', 'fix#2', 'fix#3']);
  });
}, 120_000);

test('a fix pass that commits nothing but meets a fresh medium finding gets the next pass', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const seeds = idleSecondFix(repo);
    const regressed = structuredClone(seeds['check-fix#1']);
    regressed[0].output.findings = [
      { severity: 'medium', file: 'notes.txt', title: 'the fix broke the footer', detail: 'x' },
    ];
    seedHarness(join(repo.dir, '.sail'), 'check-fix#2', regressed);
    seedHarness(join(repo.dir, '.sail'), 'check-fix#3', seeds['check-fix#1']);
    const { code, keys } = await review(repo);
    expect(code).not.toBe(0);

    expect(keys.filter((key) => key.startsWith('fix#'))).toEqual(['fix#1', 'fix#2', 'fix#3']);
  });
}, 120_000);

test('a low finding a reviewer submits reaches neither jev-triage nor the judge', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const sail = join(repo.dir, '.sail');
    const [answer] = JSON.parse(readFileSync(join(sail, 'fake', 'harness.json'), 'utf8'))['review-conventions'];
    answer.output.nits = [];
    answer.output.findings = [
      { severity: 'low', file: 'notes.txt', title: 'a stray space', detail: 'y' },
      { severity: 'medium', file: 'notes.txt', title: 'a real problem', detail: 'z' },
    ];
    seedHarness(sail, 'review-conventions', [answer]);
    const [judged] = JSON.parse(readFileSync(join(sail, 'fake', 'harness.json'), 'utf8')).judge;
    judged.output.decisions.push({ finding: 'R4', verdict: 'drop', rationale: 'Taste.', ticket: null });
    seedHarness(sail, 'judge', [judged]);
    const { code, dir } = await review(repo);
    expect(code).toBe(0);
    for (const stage of ['jev-triage', 'judge']) {
      const { findings } = callInput(dir, stage, 'findings');
      expect(findings.map((each: { id: string }) => each.id)).toEqual(['V1', 'R1', 'R2', 'R3', 'R4']);
      expect(findings.find((each: { id: string }) => each.id === 'R4').title).toBe('a real problem');
      expect(findings.map((each: { severity: string }) => each.severity)).not.toContain('low');
    }
  });
}, 120_000);

test('a review whose findings are all dropped starts no fix pass and merges', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    seedValidate(repo, [null, null]);
    judgeSeed(repo, { D1: 'drop', R1: 'drop', R2: 'drop', R3: 'drop' });
    const { code, stderr, keys, dir } = await review(repo);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(keys.filter((key) => /^(fix|jev-fix|check-fix)#/.test(key))).toEqual([]);
    expect(keys).not.toContain('validate#2');
    expect(keys).toContain('merge#1');
    const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as Summary;
    expect(summary.loops?.fix).toBeUndefined();
    expect((await pullRequest(repo)).labels).not.toContain('needs-human');
  });
}, 120_000);

test("a review whose fix loop makes two passes resumes fix#1's session in fix#2, which is sent the resume prompt", async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const seeds = idleSecondFix(repo);
    seedHarness(join(repo.dir, '.sail'), 'check-fix#2', seeds['check-fix#1']);
    const { dir } = await review(repo);
    const rendered = readEvents(dir).flatMap((event) =>
      event.type === 'prompt:rendered' && event.key.startsWith('fix#') ? [event] : [],
    );
    expect(rendered.map((event) => [event.key, event.resumes ?? null])).toEqual([
      ['fix#1', null],
      ['fix#2', 'fix#1'],
    ]);
    const folder = readdirSync(dir).find((name) => name.replace(/^\d+-/, '') === 'fix') ?? '';
    const prompt = readFileSync(join(dir, folder, 'call-2', 'prompt.md'), 'utf8');
    expect(prompt).toContain('Your last pass didn');
    expect(prompt).not.toContain('Fix this pull request');
  });
});
