// A call's turns as the cost-per-turn strip draws them: one bar per turn with its cost and token deltas, the marks that
// make a cache bust or a runaway answer stand out, and the line that sums up the context and the one that adds the provider's total. Pure: the view holds no
// arithmetic. The thresholds are page constants.
import { cost, tokens } from './format';
import type { TurnUsage } from './run-model';

export interface TurnBar {
  turn: number;
  session: number;
  costUsd: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  mark?: 'cache-write' | 'output';
  capped: boolean;
  height: number;
  start: number;
}

/** A cache-write delta over this marks its turn. */
export const CACHE_WRITE_MARK = 3000;
/** A turn whose weighted output share is over this is mostly output. */
export const OUTPUT_SHARE_MARK = 0.5;
/** The scale tops out at this many times the median turn cost. */
export const CAP_TIMES_MEDIAN = 3;
/** Anthropic's price ratios, so output weighs against input without the page knowing a model's prices. */
export const PRICE_RATIO = { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 };

interface Delta {
  record: TurnUsage;
  costUsd: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  start: number;
}

/** Each record less the one before it in its session, a session's first measured from zero, clamped at 0. */
function deltas(records: readonly TurnUsage[]): Delta[] {
  return records.map((record, i) => {
    const prev = i > 0 && records[i - 1]?.session === record.session ? records[i - 1] : undefined;
    const by = (field: 'costUsdSoFar' | 'input' | 'cacheRead' | 'cacheWrite' | 'output') =>
      Math.max(0, record[field] - (prev?.[field] ?? 0));
    return {
      record,
      costUsd: by('costUsdSoFar'),
      input: by('input'),
      cacheRead: by('cacheRead'),
      cacheWrite: by('cacheWrite'),
      output: by('output'),
      start: records[i - 1]?.at ?? 0,
    };
  });
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? (sorted[mid] ?? 0) : ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

function markOf(d: Delta): TurnBar['mark'] {
  if (d.cacheWrite > CACHE_WRITE_MARK) return 'cache-write';
  const weighted = PRICE_RATIO.output * d.output;
  const all =
    PRICE_RATIO.input * d.input +
    PRICE_RATIO.cacheRead * d.cacheRead +
    PRICE_RATIO.cacheWrite * d.cacheWrite +
    weighted;
  return all > 0 && weighted / all > OUTPUT_SHARE_MARK ? 'output' : undefined;
}

/** One bar per record: its cost and token deltas, its mark, whether the scale's cap cut it and its height from 0 to 1. */
export function turnBars(records: readonly TurnUsage[]): TurnBar[] {
  const all = deltas(records);
  const costs = all.map((d) => d.costUsd);
  const max = Math.max(0, ...costs);
  const top = all.length >= 3 ? Math.min(max, CAP_TIMES_MEDIAN * median(costs)) : max;
  return all.map((d) => {
    const bar: TurnBar = {
      turn: d.record.turn,
      session: d.record.session,
      costUsd: d.costUsd,
      input: d.input,
      cacheRead: d.cacheRead,
      cacheWrite: d.cacheWrite,
      output: d.output,
      capped: d.costUsd > top,
      height: top > 0 ? Math.min(1, d.costUsd / top) : 0,
      start: d.start,
    };
    const mark = markOf(d);
    if (mark !== undefined) bar.mark = mark;
    return bar;
  });
}

/** How the context grew and how much of the input was cached, in one line. */
export function contextLine(records: readonly TurnUsage[]): string {
  const all = deltas(records);
  const first = (all[0]?.input ?? 0) + (all[0]?.cacheRead ?? 0) + (all[0]?.cacheWrite ?? 0);
  const last = [...all].reverse().find((d) => d.cacheRead > 0)?.cacheRead;
  if (last === undefined) return 'no cached tokens read';
  const ends = records.filter((record, i) => records[i + 1]?.session !== record.session);
  const sum = (field: 'input' | 'cacheRead' | 'cacheWrite') => ends.reduce((n, record) => n + record[field], 0);
  const total = sum('input') + sum('cacheRead') + sum('cacheWrite');
  const share = total > 0 ? Math.round((sum('cacheRead') / total) * 100) : 0;
  return `context ${tokens(first)} → ${tokens(last)} cached tokens a turn · ${share}% of input cached`;
}

/** The last turn's cost, its share of the call, its output and its number, in one line. */
export function lastTurnLine(bars: readonly TurnBar[]): string | undefined {
  if (bars.length === 0) return undefined;
  const last = bars[bars.length - 1] as TurnBar;
  const sum = bars.reduce((n, bar) => n + bar.costUsd, 0);
  const share = sum > 0 ? Math.round((last.costUsd / sum) * 100) : 0;
  return `last turn ${cost(last.costUsd)} · ${share}% of the call (${tokens(last.output)} output) · ${last.turn}`;
}

/** What the provider's total holds beyond the turns: each session's total less its last turn record, summed. */
export function totalLine(records: readonly TurnUsage[], totals: readonly TurnUsage[]): string | undefined {
  if (totals.length === 0) return undefined;
  let costUsd = 0;
  let output = 0;
  for (const total of totals) {
    const last = records.filter((record) => record.session === total.session).at(-1);
    costUsd += Math.max(0, total.costUsdSoFar - (last?.costUsdSoFar ?? 0));
    output += Math.max(0, total.output - (last?.output ?? 0));
  }
  return `provider total adds ${cost(costUsd)} · out ${tokens(output)} beyond the turns`;
}
