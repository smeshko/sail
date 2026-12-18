// sail's own `review` workflow, end to end on the fakes: a pull request that changes a review prompt or a review settings
// file has the replay set scored and the scores in its report, and the replay never changes a merge or a hand-over. The
// other parts are the `test/sail-review-*-run.test.ts` files, which share `test/helpers/own-review.ts`.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJournal } from '../src/engine/journal';
import { oneRound, pullRequest, review, reviewMarkdown, seedReplay, setUp } from './helpers/own-review';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

const PROMPT = 'packages/sail-workflows/stages/review-bugs/prompt.md';
const SETTINGS = '.sail/workflows/review/settings.json';
const scores = { agreement: 0.9, passRate: 0.8, costPerRun: 0.4 };
const clean = (paths: string[], changed = { ...scores, costPerRun: 0.44 }, dropped: string[] = []) => ({
  paths,
  clean: true,
  reason: null,
  base: scores,
  changed,
  dropped,
  costMarginPercent: 20,
  capUsd: 10,
  spentUsd: 3.2,
});
const notClean = (reason: string) => ({
  ...clean([PROMPT]),
  clean: false,
  reason,
  base: null,
  changed: null,
  spentUsd: null,
});

/** A pull request whose head appends to a review prompt, on one fix round, with the replay `reports` seeded. */
function promptChange(repo: TempRepo, reports?: { exit: number; output: object }[]): void {
  setUp(repo, undefined, PROMPT);
  oneRound(repo);
  if (reports !== undefined) seedReplay(repo, reports);
}

test('a prompt change journals replay-changes, replay and report in order, reports the scores, and is handed over as a gate-file change', async () => {
  await withTempRepo(async (repo) => {
    promptChange(repo, [{ exit: 0, output: clean([PROMPT]) }]);
    const { code, keys, dir } = await review(repo);
    // A review prompt is in the workflow package, every file of which is a gate file.
    expect(code).toBe(1);
    const at = keys.indexOf('replay-changes#1');
    expect(keys.slice(at, at + 3)).toEqual(['replay-changes#1', 'set-replay#1', 'report#1']);
    expect(keys.slice(-2)).toEqual(['gate-files#1', 'hand-over#1']);
    const report = reviewMarkdown(dir);
    expect(report).toContain('### Replay');
    expect(report).toContain('| agreement | 0.90 | 0.90 | held |');
    expect(report).toContain('| $ per run | $0.40 | $0.44 | held |');
    expect(report).toContain('No score dropped.');
    const comment = (await pullRequest(repo)).comments.join('\n');
    expect(comment).toContain('### Replay');
  });
}, 120_000);

test('a dropped score is named in the report and changes no hand-over', async () => {
  await withTempRepo(async (repo) => {
    promptChange(repo, [
      { exit: 0, output: clean([PROMPT], { agreement: 0.8, passRate: 0.8, costPerRun: 0.4 }, ['agreement']) },
    ]);
    const { code, keys, dir } = await review(repo);
    expect(code).toBe(1);
    expect(keys.slice(-2)).toEqual(['gate-files#1', 'hand-over#1']);
    expect(reviewMarkdown(dir)).toContain('Dropped: agreement.');
  });
}, 120_000);

test('a settings change reports the replay and is still handed over as a gate-file change', async () => {
  await withTempRepo(async (repo) => {
    const settings = JSON.parse(readFileSync(join(import.meta.dir, '..', SETTINGS), 'utf8'));
    settings.leakYes = settings.leakYes === 0.5 ? 0.6 : 0.5;
    setUp(repo, undefined, undefined, { [SETTINGS]: `${JSON.stringify(settings, null, 2)}\n` });
    oneRound(repo);
    seedReplay(repo, [{ exit: 0, output: clean([SETTINGS]) }]);
    const { code, keys, dir } = await review(repo);
    expect(code).toBe(1);
    expect(keys.filter((key) => key.startsWith('merge#'))).toEqual([]);
    expect(reviewMarkdown(dir)).toContain('### Replay');
    const pr = await pullRequest(repo);
    expect(pr.comments.at(-1)).toContain(`the pull request changes gate files: ${SETTINGS}; a person merges it`);
  });
}, 120_000);

test('a change to neither kind of file journals replay-changes with no paths, no set-replay, and no Replay section', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    oneRound(repo);
    const { code, keys, dir } = await review(repo);
    expect(code).toBe(0);
    expect(keys).toContain('replay-changes#1');
    expect(keys.filter((key) => key.startsWith('set-replay#'))).toEqual([]);
    const entry = readJournal(dir).entries.find((each) => each.key === 'replay-changes#1');
    expect(entry?.output).toEqual({ paths: [] });
    expect(reviewMarkdown(dir)).not.toContain('### Replay');
  });
}, 120_000);

test('a replay that is not clean is reported with its reason and the pull request is handed over as before', async () => {
  await withTempRepo(async (repo) => {
    promptChange(repo, [{ exit: 0, output: notClean('the replay passed its cap of $10.00') }]);
    const { code, keys, dir } = await review(repo);
    expect(code).toBe(1);
    expect(keys.slice(-2)).toEqual(['gate-files#1', 'hand-over#1']);
    expect(reviewMarkdown(dir)).toContain('No clean replay: the replay passed its cap of $10.00.');
  });
}, 120_000);

test('a set-replay stage that ends in error is reported as no clean replay, and the pull request is handed over as before', async () => {
  await withTempRepo(async (repo) => {
    promptChange(repo, [{ exit: 3, output: {} }]);
    const { code, keys, dir } = await review(repo);
    expect(code).toBe(1);
    expect(keys.slice(-2)).toEqual(['gate-files#1', 'hand-over#1']);
    expect(reviewMarkdown(dir)).toContain('No clean replay: the set-replay stage ended in error: ');
  });
}, 120_000);
