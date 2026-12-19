// The cost report: what the runs beside a `.sail/` cost, folded from each run's `events.ndjson`. A call's `costUsd` in
// `summary.json` is its latest session's alone, so the figures are summed from every `harness:session_end`, the events
// `summary.json`'s own total sums. The scan reads each file as text and parses only the lines that hold a marker, with
// no schema check, so a run an older sail wrote still counts.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { listRuns, type RunListing } from './runs';

/** One session: the call key it ran under, and what it cost on the model it ran on. */
export interface SessionCost {
  key: string;
  /** The key up to `#`. */
  stage: string;
  /** The key up to `/`: the call. */
  callKey: string;
  model: string;
  costUsd: number;
  turns: number;
}

/** What one run's events hold of the report. */
export interface RunCost {
  sessions: SessionCost[];
  /** The pull request numbers it merged, each once. */
  merged: number[];
}

/** A run's fold with the size and mtime of the events file it was read from. */
export interface CachedRunCost {
  size: number;
  mtimeMs: number;
  cost: RunCost;
}

export interface CostReport {
  /** The runs counted. */
  runs: number;
  /** The runs left out for events or a header that can't be read. */
  skipped: number;
  totalUsd: number;
  merged: number[];
  perMergedUsd?: number;
  workflows: { workflow: string; runs: number; usd: number; share: number; p10: number; p50: number; p90: number }[];
  stages: { workflow: string; stage: string; calls: number; usd: number; usdPerCall: number; turnsPerCall: number }[];
  /** How many stages there were before the cut to `top`. */
  stagesTotal: number;
  models: { model: string; sessions: number; usd: number; share: number }[];
  /** The earliest and latest `startedAt` counted. */
  from?: string;
  to?: string;
}

const MARKERS = ['"harness:session_start"', '"harness:session_end"', '"codehost:merged"'];
export const DEFAULT_TOP = 10;
const UNKNOWN_MODEL = 'unknown';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const amount = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
const before = (text: string, separator: string): string => {
  const at = text.indexOf(separator);
  return at < 0 ? text : text.slice(0, at);
};

/** The sessions and merges in the text of an `events.ndjson`. A line that isn't JSON, or lacks the fields, is ignored. */
export function foldRunCost(text: string): RunCost {
  const sessions: SessionCost[] = [];
  const merged: number[] = [];
  const models = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (!MARKERS.some((marker) => line.includes(marker))) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;
    if (event.type === 'codehost:merged') {
      if (typeof event.number === 'number' && !merged.includes(event.number)) merged.push(event.number);
      continue;
    }
    if (typeof event.key !== 'string') continue;
    if (event.type === 'harness:session_start') {
      if (typeof event.model === 'string') models.set(event.key, event.model);
    } else if (event.type === 'harness:session_end') {
      const usage = isRecord(event.usage) ? event.usage : {};
      sessions.push({
        key: event.key,
        stage: before(event.key, '#'),
        callKey: before(event.key, '/'),
        model: models.get(event.key) ?? UNKNOWN_MODEL,
        costUsd: amount(usage.costUsd),
        turns: amount(event.turns),
      });
      // A later session of the key starts with its own `session_start`; one with none is under `unknown`.
      models.delete(event.key);
    }
  }
  return { sessions, merged };
}

/** The cutoff `value` names: `<n>h`, `<n>d` or `<n>w` before `now`, `YYYY-MM-DD` at UTC midnight, or `today`, the machine's local midnight of `now`'s day. */
export function parseSince(value: string, now: Date): Date | { refused: string } {
  if (value === 'today') return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const duration = /^([1-9][0-9]*)([hdw])$/.exec(value);
  if (duration?.[1] !== undefined && duration[2] !== undefined) {
    const hours = { h: 1, d: 24, w: 168 }[duration[2] as 'h' | 'd' | 'w'];
    const cutoff = new Date(now.getTime() - Number(duration[1]) * hours * 3_600_000);
    // A duration past what a Date can hold makes an invalid one: refused like any other.
    if (!Number.isNaN(cutoff.getTime())) return cutoff;
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const date = new Date(`${value}T00:00:00Z`);
    if (!Number.isNaN(date.getTime()) && date.toISOString().startsWith(value)) return date;
  }
  return { refused: `--since '${value}' is not a duration like 7d, 12h or 2w, or a date like 2026-09-01, or today` };
}

/** The nearest-rank percentile `p` of `sorted`, ascending: `sorted[ceil(p × n / 100) − 1]`. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.max(1, Math.ceil((p * sorted.length) / 100));
  return sorted[Math.min(rank, sorted.length) - 1] ?? 0;
}

const workflowName = (listed: RunListing): string | undefined =>
  listed.workflow === undefined ? undefined : listed.workflow.slice(0, listed.workflow.lastIndexOf('@'));

/** The fold of the events file at `file`, read again only when its size or mtime moved from `cache`'s entry. */
function readCost(dir: string, cache: Map<string, CachedRunCost> | undefined): RunCost | undefined {
  const file = join(dir, 'events.ndjson');
  try {
    if (!existsSync(file)) return undefined;
    const { size, mtimeMs } = statSync(file);
    const cached = cache?.get(dir);
    if (cached !== undefined && cached.size === size && cached.mtimeMs === mtimeMs) return cached.cost;
    const cost = foldRunCost(readFileSync(file, 'utf8'));
    cache?.set(dir, { size, mtimeMs, cost });
    return cost;
  } catch {
    return undefined;
  }
}

const byUsdThenName = (a: { usd: number }, b: { usd: number }, nameA: string, nameB: string) =>
  b.usd - a.usd || (nameA < nameB ? -1 : nameA > nameB ? 1 : 0);

/**
 * The report for the runs beside `sailDir`: those started at or after `since`, of `workflow` when given. A run `refuse`
 * gives a reason for is skipped, and none of its files is read.
 */
export function costReport(
  sailDir: string,
  options: {
    since?: Date;
    workflow?: string;
    top?: number;
    cache?: Map<string, CachedRunCost>;
    refuse?: (dir: string) => string | undefined;
  } = {},
): CostReport {
  let skipped = 0;
  const perRun = new Map<string, { usd: number; runs: number; list: number[] }>();
  const stages = new Map<string, { workflow: string; stage: string; usd: number; turns: number; calls: Set<string> }>();
  const models = new Map<string, { sessions: number; usd: number }>();
  const merged: number[] = [];
  let runs = 0;
  let totalUsd = 0;
  let from: number | undefined;
  let to: number | undefined;
  for (const listed of listRuns(sailDir, options.refuse)) {
    const workflow = workflowName(listed);
    if (workflow === undefined) {
      skipped++;
      continue;
    }
    if (options.workflow !== undefined && workflow !== options.workflow) continue;
    const started = listed.startedAt === undefined ? Number.NaN : Date.parse(listed.startedAt);
    if (options.since !== undefined && !(started >= options.since.getTime())) {
      if (Number.isNaN(started)) skipped++;
      continue;
    }
    const cost = readCost(listed.dir, options.cache);
    if (cost === undefined) {
      skipped++;
      continue;
    }
    runs++;
    if (!Number.isNaN(started)) {
      from = Math.min(from ?? started, started);
      to = Math.max(to ?? started, started);
    }
    let runUsd = 0;
    for (const session of cost.sessions) {
      runUsd += session.costUsd;
      const stageKey = `${workflow}\0${session.stage}`;
      const stage = stages.get(stageKey) ?? { workflow, stage: session.stage, usd: 0, turns: 0, calls: new Set() };
      stage.usd += session.costUsd;
      stage.turns += session.turns;
      stage.calls.add(`${listed.runId}\0${session.callKey}`);
      stages.set(stageKey, stage);
      const model = models.get(session.model) ?? { sessions: 0, usd: 0 };
      model.sessions++;
      model.usd += session.costUsd;
      models.set(session.model, model);
    }
    totalUsd += runUsd;
    const entry = perRun.get(workflow) ?? { usd: 0, runs: 0, list: [] };
    entry.usd += runUsd;
    entry.runs++;
    entry.list.push(runUsd);
    perRun.set(workflow, entry);
    for (const number of cost.merged) if (!merged.includes(number)) merged.push(number);
  }
  const share = (usd: number) => (totalUsd > 0 ? usd / totalUsd : 0);
  const allStages = [...stages.values()]
    .map((s) => ({
      workflow: s.workflow,
      stage: s.stage,
      calls: s.calls.size,
      usd: s.usd,
      usdPerCall: s.usd / s.calls.size,
      turnsPerCall: s.turns / s.calls.size,
    }))
    .sort((a, b) => byUsdThenName(a, b, `${a.workflow} ${a.stage}`, `${b.workflow} ${b.stage}`));
  const report: CostReport = {
    runs,
    skipped,
    totalUsd,
    merged,
    workflows: [...perRun.entries()]
      .map(([workflow, entry]) => {
        const sorted = [...entry.list].sort((a, b) => a - b);
        return {
          workflow,
          runs: entry.runs,
          usd: entry.usd,
          share: share(entry.usd),
          p10: percentile(sorted, 10),
          p50: percentile(sorted, 50),
          p90: percentile(sorted, 90),
        };
      })
      .sort((a, b) => byUsdThenName(a, b, a.workflow, b.workflow)),
    stages: allStages.slice(0, options.top ?? DEFAULT_TOP),
    stagesTotal: allStages.length,
    models: [...models.entries()]
      .map(([model, entry]) => ({ model, sessions: entry.sessions, usd: entry.usd, share: share(entry.usd) }))
      .sort((a, b) => byUsdThenName(a, b, a.model, b.model)),
  };
  if (merged.length > 0) report.perMergedUsd = totalUsd / merged.length;
  if (from !== undefined && to !== undefined) {
    report.from = new Date(from).toISOString();
    report.to = new Date(to).toISOString();
  }
  return report;
}
