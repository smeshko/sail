// A comparison's record (CONTEXT.md, Comparison): `comparisons/<id>/comparison.json` in the source run's directory,
// validated as sail.comparison.v1, and the figures the estimate and the report are computed from it.
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeOwnFile } from './call-dir';
import { listRuns } from './runs';
import { validateDocument } from './schemas';
import type { Variant } from './variant';

export const COMPARISONS_DIR = 'comparisons';
export const COMPARISON_FILE = 'comparison.json';

export interface ComparisonSide {
  model: string;
  harness?: string;
  effort?: string;
  tools?: string[];
}

export interface TrialResult {
  call: number;
  side: 'a' | 'b';
  index: number;
  outcome: string;
  costUsd: number;
  turns?: number;
  durationMs?: number;
  agrees?: boolean;
  dir: string;
}

export interface Comparison {
  schema: 'sail.comparison.v1';
  id: string;
  runId: string;
  stage: string;
  calls: number[];
  trials: number;
  variant: Variant;
  sides: { a: ComparisonSide; b: ComparisonSide };
  status: 'running' | 'completed' | 'interrupted' | 'failed';
  startedAt: string;
  finishedAt?: string;
  estimate: { a: number; b: number | null };
  fields: string[];
  recorded: { call: number; outcome: string; costUsd: number }[];
  results: TrialResult[];
}

export const comparisonDir = (runDir: string, id: string): string => join(runDir, COMPARISONS_DIR, id);

/** Writes the comparison whole, replacing what was there; one that breaks its schema is refused. */
export function writeComparison(runDir: string, comparison: Comparison): void {
  const issues = validateDocument('sail.comparison.v1', comparison);
  if (issues.length > 0) {
    throw new Error(
      `comparison ${comparison.id} breaks sail.comparison.v1: ${issues.map((i) => `${i.path} ${i.message}`).join('; ')}`,
    );
  }
  const dir = comparisonDir(runDir, comparison.id);
  mkdirSync(dir, { recursive: true });
  writeOwnFile(join(dir, COMPARISON_FILE), `${JSON.stringify(comparison, null, 2)}\n`);
}

/** The stored comparison, or why it can't be read. */
export function readComparison(runDir: string, id: string): Comparison | { problem: string } {
  const path = join(comparisonDir(runDir, id), COMPARISON_FILE);
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return { problem: `${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
  const issues = validateDocument('sail.comparison.v1', parsed);
  if (issues.length > 0) {
    return { problem: `${path}: ${issues.map((i) => `${i.path} ${i.message}`).join('; ')}` };
  }
  return parsed as Comparison;
}

export interface ComparisonListing {
  id: string;
  runId: string;
  runDir: string;
  comparison?: Comparison;
  problem?: string;
}

/** Every comparison beside `sailDir`, run by run (oldest run first), each run's by id. */
export function listComparisons(sailDir: string): ComparisonListing[] {
  const found: ComparisonListing[] = [];
  for (const run of listRuns(sailDir)) {
    const root = join(run.dir, COMPARISONS_DIR);
    if (!existsSync(root)) continue;
    const ids = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    for (const id of ids) {
      const read = readComparison(run.dir, id);
      found.push(
        'problem' in read
          ? { id, runId: run.runId, runDir: run.dir, problem: read.problem }
          : { id, runId: run.runId, runDir: run.dir, comparison: read },
      );
    }
  }
  return found;
}

export interface Range {
  mean: number;
  min: number;
  max: number;
}

export interface SideStats {
  count: number;
  cost: Range;
  turns?: Range;
  durationMs?: Range;
  outcomes: Record<string, number>;
  agreeing: number;
}

function rangeOf(values: number[]): Range | undefined {
  if (values.length === 0) return undefined;
  return {
    mean: values.reduce((sum, v) => sum + v, 0) / values.length,
    min: Math.min(...values),
    max: Math.max(...values),
  };
}

/** The figures the report prints for one side of `comparison`. */
export function sideStats(comparison: Comparison, side: 'a' | 'b'): SideStats {
  const results = comparison.results.filter((r) => r.side === side);
  const outcomes: Record<string, number> = {};
  for (const r of results) outcomes[r.outcome] = (outcomes[r.outcome] ?? 0) + 1;
  const turns = rangeOf(results.flatMap((r) => (r.turns === undefined ? [] : [r.turns])));
  const durationMs = rangeOf(results.flatMap((r) => (r.durationMs === undefined ? [] : [r.durationMs])));
  return {
    count: results.length,
    cost: rangeOf(results.map((r) => r.costUsd)) ?? { mean: 0, min: 0, max: 0 },
    ...(turns === undefined ? {} : { turns }),
    ...(durationMs === undefined ? {} : { durationMs }),
    outcomes,
    agreeing: results.filter((r) => r.agrees === true).length,
  };
}
