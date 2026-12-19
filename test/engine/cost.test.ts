// The cost report: the fold of one run's events, `--since`, the percentile, and the report over copies of the golden run.
import { expect, test } from 'bun:test';
import { appendFileSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type CachedRunCost, costReport, foldRunCost, parseSince, percentile } from '../../src/engine/cost';
import { copyGoldenRun, emptySailDir, GOLDEN_RUN, GOLDEN_RUN_ID } from '../helpers/golden-run';
import { withTempRepo } from '../helpers/temp-repo';

const goldenEvents = () => readFileSync(join(GOLDEN_RUN, 'events.ndjson'), 'utf8');
const line = (event: Record<string, unknown>) => `${JSON.stringify(event)}\n`;
const start = (key: string, model: string) =>
  line({ type: 'harness:session_start', key, adapter: 'fake', sessionId: 's', model });
const end = (key: string, costUsd: number, turns = 1) =>
  line({ type: 'harness:session_end', key, outcome: 'done', turns, toolCalls: 0, denials: 0, usage: { costUsd } });
const merged = (number: number) => line({ type: 'codehost:merged', number, method: 'squash', sha: 'abc' });

test("foldRunCost of the golden run's events gives five sessions that sum to its summary's total", () => {
  const { sessions, merged: numbers } = foldRunCost(goldenEvents());
  const summary = JSON.parse(readFileSync(join(GOLDEN_RUN, 'summary.json'), 'utf8'));
  expect(sessions).toHaveLength(5);
  expect(sessions.reduce((sum, s) => sum + s.costUsd, 0)).toBeCloseTo(summary.totals.usage.costUsd, 9);
  expect(sessions.reduce((sum, s) => sum + s.costUsd, 0)).toBeCloseTo(1.35, 9);
  expect(numbers).toEqual([]);
});

test('a key with two sessions counts both under one call, and a backup try is under the model it ran on', () => {
  const text =
    start('implement#1', 'model-a') +
    end('implement#1', 0.5, 3) +
    start('implement#1', 'backup-b') +
    end('implement#1', 0.25, 2);
  expect(foldRunCost(text).sessions).toEqual([
    { key: 'implement#1', stage: 'implement', callKey: 'implement#1', model: 'model-a', costUsd: 0.5, turns: 3 },
    { key: 'implement#1', stage: 'implement', callKey: 'implement#1', model: 'backup-b', costUsd: 0.25, turns: 2 },
  ]);
});

test('a multi-step key is under its stage and its call, and a session with no start is under unknown', () => {
  expect(foldRunCost(end('publish#2/describe', 0.1)).sessions).toEqual([
    { key: 'publish#2/describe', stage: 'publish', callKey: 'publish#2', model: 'unknown', costUsd: 0.1, turns: 1 },
  ]);
});

test('a torn line, a line of another shape and a message quoting an event are ignored', () => {
  const quoted = line({ type: 'agent:message', key: 'x#1', text: '{"type":"harness:session_end","key":"x#1"}' });
  const text = `${start('a#1', 'm')}${end('a#1', 0.5)}${quoted}{"type":"harness:session_end","key":"a#1","usage":\n${line({ type: 'harness:session_end', key: 7 })}`;
  expect(foldRunCost(text).sessions.map((s) => s.costUsd)).toEqual([0.5]);
});

test('a cost that is not a finite number at or above zero counts as 0', () => {
  const bad = line({ type: 'harness:session_end', key: 'a#1', turns: -1, usage: { costUsd: -3 } });
  expect(foldRunCost(bad).sessions[0]).toMatchObject({ costUsd: 0, turns: 0 });
});

test('a pull request merged twice is in merged once', () => {
  expect(foldRunCost(merged(7) + merged(7) + merged(8)).merged).toEqual([7, 8]);
});

test.each<[string, string | undefined]>([
  ['12h', '2026-09-30T00:00:00.000Z'],
  ['2d', '2026-09-28T12:00:00.000Z'],
  ['1w', '2026-09-23T12:00:00.000Z'],
  ['2026-09-01', '2026-09-01T00:00:00.000Z'],
  ['0d', undefined],
  ['soon', undefined],
  ['7', undefined],
  ['2026-13-40', undefined],
  ['2026-02-30', undefined],
  ['999999999d', undefined],
])('parseSince(%s)', (value, expected) => {
  const result = parseSince(value, new Date('2026-09-30T12:00:00Z'));
  if (expected === undefined) expect(result).toEqual({ refused: expect.stringContaining('--since') });
  else expect(result).toEqual(new Date(expected));
});

test('parseSince accepts today as local midnight', () => {
  const now = new Date(2026, 8, 30, 15, 45);
  expect(parseSince('today', now)).toEqual(new Date(2026, 8, 30));
  const refused = parseSince('soon', now);
  expect(refused).toEqual({ refused: expect.stringContaining('today') });
});

test('percentile is the nearest rank', () => {
  expect(percentile([1, 2, 3, 4], 50)).toBe(2);
  expect(percentile([5], 10)).toBe(5);
  expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
  expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 10)).toBe(1);
  expect(percentile([], 50)).toBe(0);
});

const RUN_2 = 'FAKE-2-01M3C0Q5ZJ3K8T1V9XRJ5KWD3P';
const RUN_3 = 'FAKE-3-01M3A7H2KQ9V4T6V2XRJ5KWD3M';

test('costReport adds up the stages and the models to the total, and the merges to one count', async () => {
  await withTempRepo((repo) => {
    const sail = emptySailDir(repo.dir);
    copyGoldenRun(repo.dir);
    const second = copyGoldenRun(repo.dir, { runId: RUN_2, startedAt: '2026-09-26T10:00:00.000Z' });
    appendFileSync(join(second, 'events.ndjson'), merged(5));
    appendFileSync(
      join(copyGoldenRun(repo.dir, { runId: RUN_3, startedAt: '2026-09-27T10:00:00.000Z' }), 'events.ndjson'),
      merged(5),
    );
    const report = costReport(sail, { top: 100 });
    expect(report.runs).toBe(3);
    expect(report.totalUsd).toBeCloseTo(4.05, 9);
    expect(report.merged).toEqual([5]);
    expect(report.perMergedUsd).toBeCloseTo(4.05, 9);
    expect(report.stages.reduce((sum, s) => sum + s.usd, 0)).toBeCloseTo(report.totalUsd, 9);
    expect(report.models.reduce((sum, m) => sum + m.usd, 0)).toBeCloseTo(report.totalUsd, 9);
    expect(report.models.map((m) => m.model)).toEqual(['claude-sonnet-5', 'claude-opus-5-5']);
    const [workflow] = report.workflows;
    expect(report.workflows).toHaveLength(1);
    expect(workflow).toMatchObject({ workflow: 'ticket-to-pr', runs: 3, share: 1 });
    for (const p of [workflow?.p10, workflow?.p50, workflow?.p90]) expect(p).toBeCloseTo(1.35, 9);
    expect(report.stages[0]).toMatchObject({ workflow: 'ticket-to-pr', stage: 'implement', calls: 6 });
    expect(report.from).toBe('2026-09-25T09:00:00.000Z');
    expect(report.to).toBe('2026-09-27T10:00:00.000Z');
  });
});

test('costReport without a merge has no per-merged figure, and top cuts the stages', async () => {
  await withTempRepo((repo) => {
    const sail = emptySailDir(repo.dir);
    copyGoldenRun(repo.dir);
    const report = costReport(sail, { top: 2 });
    expect(report.perMergedUsd).toBeUndefined();
    expect(report.stages).toHaveLength(2);
    expect(report.stagesTotal).toBe(4);
    expect(costReport(sail).stages).toHaveLength(4);
  });
});

test('costReport leaves out a run before since or of another workflow without reading its events', async () => {
  await withTempRepo((repo) => {
    const sail = emptySailDir(repo.dir);
    copyGoldenRun(repo.dir, { startedAt: '2026-09-20T00:00:00.000Z' });
    copyGoldenRun(repo.dir, { runId: RUN_2, startedAt: '2026-09-26T10:00:00.000Z' });
    // Unreadable events would count as skipped if they were opened.
    rmSync(join(repo.dir, '.sail-runs', GOLDEN_RUN_ID, 'events.ndjson'));
    const since = costReport(sail, { since: new Date('2026-09-25T00:00:00Z') });
    expect(since).toMatchObject({ runs: 1, skipped: 0 });
    expect(costReport(sail, { workflow: 'other' })).toMatchObject({ runs: 0, skipped: 0, totalUsd: 0 });
    expect(costReport(sail, { workflow: 'ticket-to-pr', since: new Date('2026-09-25T00:00:00Z') }).runs).toBe(1);
  });
});

test('costReport counts a run with no events file or an unreadable header as skipped', async () => {
  await withTempRepo((repo) => {
    const sail = emptySailDir(repo.dir);
    copyGoldenRun(repo.dir);
    rmSync(join(copyGoldenRun(repo.dir, { runId: RUN_2 }), 'events.ndjson'));
    writeFileSync(join(copyGoldenRun(repo.dir, { runId: RUN_3 }), 'run.json'), '{');
    const report = costReport(sail);
    expect(report).toMatchObject({ runs: 1, skipped: 2 });
    expect(report.totalUsd).toBeCloseTo(1.35, 9);
  });
});

test('costReport reads an unchanged events file once, and a grown one again', async () => {
  await withTempRepo((repo) => {
    const sail = emptySailDir(repo.dir);
    const dir = copyGoldenRun(repo.dir);
    const cache = new Map<string, CachedRunCost>();
    expect(costReport(sail, { cache }).totalUsd).toBeCloseTo(1.35, 9);
    expect(cache.size).toBe(1);
    const cached = cache.get(dir);
    // A cached fold is used while the file's size and mtime hold: a planted fold answers in place of the file.
    if (cached === undefined) throw new Error('no cache entry');
    cache.set(dir, { ...cached, cost: { sessions: [], merged: [] } });
    expect(costReport(sail, { cache }).totalUsd).toBe(0);
    appendFileSync(join(dir, 'events.ndjson'), end('extra#1', 1));
    expect(costReport(sail, { cache }).totalUsd).toBeCloseTo(2.35, 9);
  });
});

/** A copy of the golden run as a run of `workflow`, started on day `day` of September, whose events are `events`. */
function runOf(repoDir: string, index: number, workflow: string, day: number, events: string): void {
  const runId = `FAKE-${index + 10}-01M3C0Q5ZJ3K8T1V9XRJ5KWDA${index}`;
  const dir = copyGoldenRun(repoDir, { runId, startedAt: `2026-09-${String(day).padStart(2, '0')}T10:00:00.000Z` });
  const header = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  writeFileSync(join(dir, 'run.json'), JSON.stringify({ ...header, workflow: { ...header.workflow, name: workflow } }));
  writeFileSync(join(dir, 'events.ndjson'), events);
}

test('costReport splits runs by workflow, with their percentiles, shares and order counted by hand', async () => {
  await withTempRepo((repo) => {
    const sail = emptySailDir(repo.dir);
    // beta starts first, so only the tie-break on the name puts alpha, of the same cost, before it.
    runOf(repo.dir, 0, 'beta', 1, start('review#1', 'm-b') + end('review#1', 10, 2));
    runOf(repo.dir, 1, 'beta', 2, start('review#1', 'm-b') + end('review#1', 10, 4));
    for (const [i, usd] of [4, 1, 10, 3, 2].entries()) {
      runOf(repo.dir, i + 2, 'alpha', i + 3, start('implement#1', 'm-a') + end('implement#1', usd, 1));
    }
    runOf(
      repo.dir,
      7,
      'gamma',
      9,
      start('plan#1', 'm-a') + end('plan#1', 4, 1) + start('plan#2', 'm-c') + end('plan#2', 6, 5),
    );
    const report = costReport(sail, { top: 100 });
    expect(report).toMatchObject({ runs: 8, skipped: 0, totalUsd: 50 });
    expect(report.workflows).toEqual([
      { workflow: 'alpha', runs: 5, usd: 20, share: 0.4, p10: 1, p50: 3, p90: 10 },
      { workflow: 'beta', runs: 2, usd: 20, share: 0.4, p10: 10, p50: 10, p90: 10 },
      { workflow: 'gamma', runs: 1, usd: 10, share: 0.2, p10: 10, p50: 10, p90: 10 },
    ]);
    expect(report.stages).toEqual([
      { workflow: 'alpha', stage: 'implement', calls: 5, usd: 20, usdPerCall: 4, turnsPerCall: 1 },
      { workflow: 'beta', stage: 'review', calls: 2, usd: 20, usdPerCall: 10, turnsPerCall: 3 },
      { workflow: 'gamma', stage: 'plan', calls: 2, usd: 10, usdPerCall: 5, turnsPerCall: 3 },
    ]);
    expect(report.models).toEqual([
      { model: 'm-a', sessions: 6, usd: 24, share: 0.48 },
      { model: 'm-b', sessions: 2, usd: 20, share: 0.4 },
      { model: 'm-c', sessions: 1, usd: 6, share: 0.12 },
    ]);
    expect(report.from).toBe('2026-09-01T10:00:00.000Z');
    expect(report.to).toBe('2026-09-09T10:00:00.000Z');
  });
});
