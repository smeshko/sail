// sail's own `review` workflow, end to end on the fakes: a pull request that changes a review prompt or a review settings
// file has the replay set scored and the scores in its report, and a clean replay stands in for a person only on a change whose gate files are all review settings files. The
// other parts are the `test/sail-review-*-run.test.ts` files, which share `test/helpers/own-review.ts`.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJournal } from '../src/engine/journal';
import {
  editPullRequest,
  landing,
  moveBase,
  oneRound,
  pullRequest,
  review,
  reviewMarkdown,
  seedReplay,
  setUp,
} from './helpers/own-review';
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

/** A pull request whose head changes the review settings (and `gateFile`, when given), with the replay `reports` seeded. */
function settingsChange(repo: TempRepo, reports: { exit: number; output: object }[], gateFile?: string): void {
  const settings = JSON.parse(readFileSync(join(import.meta.dir, '..', SETTINGS), 'utf8'));
  settings.leakYes = settings.leakYes === 0.5 ? 0.6 : 0.5;
  setUp(repo, undefined, gateFile, { [SETTINGS]: `${JSON.stringify(settings, null, 2)}\n` });
  oneRound(repo);
  seedReplay(repo, reports);
}

const mergeKeys = (keys: string[]) => keys.filter((key) => key.startsWith('merge#'));
const OVER = 'the replays spent $12.00, over the cap of $10.00';

test('a settings-only change with a clean replay merges and reports the scores', async () => {
  await withTempRepo(async (repo) => {
    settingsChange(repo, [{ exit: 0, output: clean([SETTINGS]) }]);
    const { code, keys, dir } = await review(repo);
    expect(code).toBe(0);
    expect(keys).toContain('merge#1');
    const report = reviewMarkdown(dir);
    expect(report).toContain('### Replay');
    expect(report).toContain('No score dropped.');
  });
}, 120_000);

test('a settings-only change whose replay dropped agreement is handed over', async () => {
  await withTempRepo(async (repo) => {
    const changed = { agreement: 0.8, passRate: 0.8, costPerRun: 0.4 };
    settingsChange(repo, [{ exit: 0, output: clean([SETTINGS], changed, ['agreement']) }]);
    const { code, keys } = await review(repo);
    expect(code).toBe(1);
    expect(mergeKeys(keys)).toEqual([]);
    expect((await pullRequest(repo)).comments.at(-1)).toContain('and its replay dropped agreement; a person merges it');
  });
}, 120_000);

test('a settings-only change whose replay is not clean is handed over with its reason', async () => {
  await withTempRepo(async (repo) => {
    settingsChange(repo, [{ exit: 0, output: { ...notClean(OVER), paths: [SETTINGS] } }]);
    const { code, keys } = await review(repo);
    expect(code).toBe(1);
    expect(mergeKeys(keys)).toEqual([]);
    expect((await pullRequest(repo)).comments.at(-1)).toContain(`and has no clean replay: ${OVER}`);
  });
}, 120_000);

test('a settings-only change whose set-replay stage ends in error is handed over', async () => {
  await withTempRepo(async (repo) => {
    settingsChange(repo, [{ exit: 3, output: {} }]);
    const { code, keys } = await review(repo);
    expect(code).toBe(1);
    expect(mergeKeys(keys)).toEqual([]);
    expect((await pullRequest(repo)).comments.at(-1)).toContain(
      'and has no clean replay: the set-replay stage ended in error: ',
    );
  });
}, 120_000);

test('a change to the settings and another gate file is handed over despite a clean replay', async () => {
  await withTempRepo(async (repo) => {
    settingsChange(repo, [{ exit: 0, output: clean([SETTINGS]) }], 'bunfig.toml');
    const { code, keys } = await review(repo);
    expect(code).toBe(1);
    expect(mergeKeys(keys)).toEqual([]);
    const last = (await pullRequest(repo)).comments.at(-1);
    expect(last).toContain('the pull request changes gate files: ');
    expect(last).toContain(SETTINGS);
    expect(last).toContain('bunfig.toml');
    expect(last).not.toContain('replay');
  });
}, 120_000);

test('a clean replay does not carry to a head that moved in landing', async () => {
  await withTempRepo(async (repo) => {
    settingsChange(repo, [{ exit: 0, output: clean([SETTINGS]) }]);
    moveBase(repo, 'other.txt', 'from the base\n');
    editPullRequest(repo, { merges: ['rejected', 'merged'] });
    const { code, keys } = await review(repo);
    expect(code).toBe(1);
    expect(landing(keys).slice(-2)).toEqual(['gate-files#2', 'hand-over#1']);
    expect(keys).not.toContain('merge#2');
    expect((await pullRequest(repo)).comments.at(-1)).toContain('and its head moved to');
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
