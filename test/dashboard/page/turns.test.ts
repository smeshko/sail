// A call's usage records as the cost-per-turn strip's bars: deltas within a session, the cache-write and output marks,
// the cap at three times the median, and the context line. The input is `fix#1` of a real review run, numbers only.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cost } from '../../../src/dashboard/page/format';
import { foldRun, type TurnUsage } from '../../../src/dashboard/page/run-model';
import { contextLine, lastTurnLine, totalLine, turnBars } from '../../../src/dashboard/page/turns';
import { DASHBOARD_FIXTURES } from '../../helpers/dashboard';

const at = { ts: '2026-09-25T09:00:30.000Z', runId: 'x', key: 'fix#1' };
const folded = () => {
  const lines = readFileSync(join(DASHBOARD_FIXTURES, 'turns', 'fix-1.ndjson'), 'utf8')
    .trim()
    .split('\n');
  const events = [
    { ...at, seq: 1, type: 'stage:start', stage: 'fix', call: 1, try: 1, kind: 'agent' },
    { ...at, seq: 2, type: 'harness:session_start', adapter: 'fake', sessionId: 's', model: 'm' },
    ...lines.map((line, i) => ({ ...at, ...JSON.parse(line), seq: 3 + i })),
  ];
  return foldRun(events).cards[0];
};
const fixture = (): TurnUsage[] => folded()?.turnUsage ?? [];
const record = (
  session: number,
  turn: number,
  cacheWrite: number,
  output: number,
  costUsdSoFar: number,
): TurnUsage => ({
  session,
  turn,
  input: 0,
  cacheRead: 0,
  cacheWrite,
  output,
  costUsdSoFar,
  at: 0,
});

test('fix#1 gives 28 bars, the last turn 28 and none mostly output, five cache-write turns', () => {
  const bars = turnBars(fixture());
  expect(bars.length).toBe(28);
  expect(bars.at(-1)?.turn).toBe(28);
  expect(bars.filter((bar) => bar.mark === 'output')).toEqual([]);
  expect(bars.filter((bar) => bar.mark === 'cache-write').map((bar) => bar.turn)).toEqual([1, 3, 7, 8, 17]);
  expect(bars.filter((bar) => bar.capped).map((bar) => bar.turn)).toEqual([]);
  expect(bars[0]?.start).toBe(0);
});

test("fix#1's provider total beyond its last turn", () => {
  const card = folded();
  expect(totalLine(card?.turnUsage ?? [], card?.usageTotals ?? [])).toBe(
    'provider total adds $0.23 · out 11.6k beyond the turns',
  );
});

test('no provider totals give no total line', () => {
  expect(totalLine([record(0, 1, 0, 5, 0.1)], [])).toBeUndefined();
});

test("two sessions' totals sum, each measured from its own last record", () => {
  const records = [record(0, 3, 0, 100, 0.5), record(1, 2, 0, 200, 0.25)];
  const totals = [record(0, 4, 0, 1100, 1.5), record(1, 3, 0, 2200, 0.75)];
  expect(totalLine(records, totals)).toBe('provider total adds $1.50 · out 3.0k beyond the turns');
});

test('a session with no turn record has its whole total counted, and a total below its last record counts 0', () => {
  expect(totalLine([], [record(0, 1, 0, 1000, 0.4)])).toBe('provider total adds $0.40 · out 1.0k beyond the turns');
  expect(totalLine([record(0, 3, 0, 900, 0.9)], [record(0, 3, 0, 100, 0.1)])).toBe(
    'provider total adds $0.00 · out 0 beyond the turns',
  );
});

test("fix#1's context line", () => {
  expect(contextLine(fixture())).toBe('context 57.6k → 95.7k cached tokens a turn · 98% of input cached');
});

test("each session's first turn is measured from zero", () => {
  const bars = turnBars([record(0, 1, 0, 0, 0.1), record(0, 2, 0, 0, 0.3), record(1, 1, 0, 0, 0.05)]);
  expect(bars.map((bar) => bar.costUsd)).toEqual([0.1, 0.2, 0.05].map((n) => expect.closeTo(n, 9)));
});

test('cache write wins over mostly output', () => {
  const bars = turnBars([record(0, 1, 5000, 50000, 1)]);
  expect(bars[0]?.mark).toBe('cache-write');
});

test('under three turns nothing is capped', () => {
  const bars = turnBars([record(0, 1, 0, 0, 0.01), record(0, 2, 0, 0, 5)]);
  expect(bars.map((bar) => bar.capped)).toEqual([false, false]);
  expect(bars.map((bar) => bar.height)).toEqual([expect.closeTo(0.002, 3), 1]);
});

test('a source that restarts its count never draws a negative bar', () => {
  const bars = turnBars([record(0, 1, 0, 0, 0.5), record(0, 2, 0, 0, 0.1)]);
  expect(bars[1]?.costUsd).toBe(0);
});

test('no usage gives no bars', () => {
  expect(turnBars([])).toEqual([]);
  expect(contextLine([])).toBe('no cached tokens read');
});

test('a first turn that read nothing from cache still starts the context line at its whole context', () => {
  const first: TurnUsage = { ...record(0, 1, 0, 0, 0.1), input: 8000, cacheWrite: 2000 };
  const second: TurnUsage = { ...record(0, 2, 0, 0, 0.2), input: 8100, cacheRead: 10000, cacheWrite: 2000 };
  expect(contextLine([first, second])).toBe('context 10.0k → 10.0k cached tokens a turn · 50% of input cached');
});

test("fix#1's last turn line", () => {
  expect(lastTurnLine(turnBars(fixture()))).toBe('last turn $0.02 · 3% of the call (4 output) · 28');
});

test('no bars give no last turn line, and a zero-cost call gives 0%', () => {
  expect(lastTurnLine([])).toBeUndefined();
  expect(lastTurnLine(turnBars([record(0, 1, 0, 0, 0)]))).toBe('last turn $0.00 · 0% of the call (0 output) · 1');
});
