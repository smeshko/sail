// A comparison's record (CONTEXT.md, Comparison): `comparisons/<id>/comparison.json` in the source run's directory,
// validated as sail.comparison.v1, and the figures the estimate and the report are computed from it.
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { listedPrice, type TurnUsage, turnCost } from '../adapters/claude-code/pricing';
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
  status: 'running' | 'completed' | 'interrupted';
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

export interface RecordedSpend {
  costUsd: number;
  tokens?: { input: number; cacheRead: number; cacheWrite: number; output: number };
}

const costAt = (model: string, t: NonNullable<RecordedSpend['tokens']>): number =>
  turnCost(model, {
    input_tokens: t.input,
    cache_read_input_tokens: t.cacheRead,
    cache_creation_input_tokens: t.cacheWrite,
    output_tokens: t.output,
  } as TurnUsage);

/**
 * What a comparison is expected to cost: side A is the recorded calls' cost times `n` trials each; side B is that scaled
 * by what the recorded tokens cost at B's listed price over A's, when B changes the model, both are listed and every
 * call has its tokens, else `null`. A model B leaves as it is costs what A does.
 */
export function estimate(
  recorded: readonly RecordedSpend[],
  n: number,
  a: { model: string },
  b: { model: string },
): { a: number; b: number | null } {
  const sideA = recorded.reduce((sum, call) => sum + call.costUsd, 0) * n;
  if (a.model === b.model) return { a: sideA, b: sideA };
  if (listedPrice(a.model) === undefined || listedPrice(b.model) === undefined) return { a: sideA, b: null };
  let atA = 0;
  let atB = 0;
  for (const call of recorded) {
    if (call.tokens === undefined) return { a: sideA, b: null };
    atA += costAt(a.model, call.tokens);
    atB += costAt(b.model, call.tokens);
  }
  return { a: sideA, b: atA === 0 ? null : sideA * (atB / atA) };
}
