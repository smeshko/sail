// A comparison's record, listing, side figures and estimate.
import { expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type Comparison,
  comparisonDir,
  estimate,
  listComparisons,
  readComparison,
  sideStats,
  writeComparison,
} from '../../src/engine/comparison';
import { validateDocument, validateRunDir } from '../../src/engine/schemas';

const GOLDEN = join(import.meta.dir, '../fixtures/runs/FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N');

const comparison = (id: string, patch: Partial<Comparison> = {}): Comparison => ({
  schema: 'sail.comparison.v1',
  id,
  runId: 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N',
  stage: 'spec',
  calls: [1],
  trials: 3,
  variant: { model: 'fast' },
  sides: { a: { model: 'claude-opus-5-5' }, b: { model: 'claude-sonnet-5-5' } },
  status: 'completed',
  startedAt: '2026-01-02T03:04:05.000Z',
  estimate: { a: 1.5, b: null },
  fields: ['tasks.length'],
  recorded: [{ call: 1, outcome: 'done', costUsd: 0.5 }],
  results: [],
  ...patch,
});

const tmp = () => mkdtempSync(join(tmpdir(), 'comparison-'));

/** A `.sail/` beside a `.sail-runs/` holding a copy of the golden run under `runId`. */
function clone(...runIds: string[]): { sailDir: string; runDirs: string[] } {
  const root = tmp();
  mkdirSync(join(root, '.sail'));
  const runDirs = runIds.map((id) => {
    const dir = join(root, '.sail-runs', id);
    cpSync(GOLDEN, dir, { recursive: true });
    return dir;
  });
  return { sailDir: join(root, '.sail'), runDirs };
}

test('a comparison written is read back equal, validates, and a document without stage does not', () => {
  const dir = tmp();
  const written = comparison('ab-1');
  writeComparison(dir, written);
  expect(readComparison(dir, 'ab-1')).toEqual(written);
  expect(validateDocument('sail.comparison.v1', written)).toEqual([]);
  const { stage: _stage, ...without } = written;
  expect(validateDocument('sail.comparison.v1', without).map((i) => i.message)).toEqual(['is required']);
  expect(() => writeComparison(dir, without as unknown as Comparison)).toThrow('sail.comparison.v1');
});

test('listComparisons finds comparisons across two runs and lists an unreadable one as a problem', () => {
  const { sailDir, runDirs } = clone('run-a', 'run-b');
  const [a = '', b = ''] = runDirs;
  writeComparison(a, comparison('ab-1', { runId: 'run-a' }));
  writeComparison(b, comparison('ab-2', { runId: 'run-b' }));
  mkdirSync(comparisonDir(b, 'ab-3'), { recursive: true });
  writeFileSync(join(comparisonDir(b, 'ab-3'), 'comparison.json'), '{not json');
  const listed = listComparisons(sailDir);
  expect(listed.map((l) => [l.id, l.runId, l.comparison === undefined])).toEqual([
    ['ab-1', 'run-a', false],
    ['ab-2', 'run-b', false],
    ['ab-3', 'run-b', true],
  ]);
  expect(listed[2]?.problem).toContain('comparison.json');
});

test('sideStats gives mean, min and max of cost, turns and duration and the agreeing count for a side', () => {
  const trial = (
    side: 'a' | 'b',
    index: number,
    costUsd: number,
    turns: number,
    durationMs: number,
    agrees: boolean,
  ) => ({
    call: 1,
    side,
    index,
    outcome: agrees ? 'done' : 'blocked',
    costUsd,
    turns,
    durationMs,
    agrees,
    dir: `t${side}${index}`,
  });
  const c = comparison('ab-1', {
    results: [
      trial('a', 1, 1, 2, 1000, true),
      trial('a', 2, 3, 4, 3000, false),
      trial('a', 3, 2, 6, 2000, true),
      trial('b', 1, 9, 9, 9000, true),
    ],
  });
  expect(sideStats(c, 'a')).toEqual({
    count: 3,
    cost: { mean: 2, min: 1, max: 3 },
    turns: { mean: 4, min: 2, max: 6 },
    durationMs: { mean: 2000, min: 1000, max: 3000 },
    outcomes: { done: 2, blocked: 1 },
    agreeing: 2,
  });
  expect(sideStats(c, 'b').count).toBe(1);
});

test('estimate: A is the mean recorded cost times n per call, B is re-priced by the token ratio, null when unlisted or without tokens, A when the model is unchanged', () => {
  const tokens = { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 };
  const recorded = [
    { costUsd: 4, tokens },
    { costUsd: 4, tokens },
  ];
  const opus = { model: 'claude-opus-5-5' };
  const sonnet = { model: 'claude-sonnet-5-5' };
  // 1M input tokens cost $4 at opus and $2 at sonnet: B is half of A.
  expect(estimate(recorded, 3, opus, sonnet)).toEqual({ a: 24, b: 12 });
  expect(estimate(recorded, 3, opus, { model: 'mystery-model' })).toEqual({ a: 24, b: null });
  expect(estimate([{ costUsd: 4 }], 2, opus, sonnet)).toEqual({ a: 8, b: null });
  expect(estimate(recorded, 3, opus, opus)).toEqual({ a: 24, b: 24 });
});

test('validateRunDir reports no issue for a run directory holding a comparison with a trial result', () => {
  const { runDirs } = clone('run-a');
  const dir = runDirs[0] ?? '';
  expect(validateRunDir(dir).issues).toEqual([]);
  writeComparison(dir, comparison('ab-1'));
  const trial = join(comparisonDir(dir, 'ab-1'), 'trials', 'c1-a1', '01-spec', 'call-1');
  mkdirSync(trial, { recursive: true });
  writeFileSync(join(trial, 'result.json'), '{"not":"a result"}');
  expect(validateRunDir(dir).issues).toEqual([]);
});
