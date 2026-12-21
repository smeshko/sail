// lib/own-runs.mjs: the runs a step counts as its own, $RUN_ID then the runs it was seeded from, read from the run
// headers beside the run directory above $STAGE_OUT.
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OWN_PACKAGE } from '../../../helpers/own-sail';

const { ownRuns } = (await import(join(OWN_PACKAGE, 'lib', 'own-runs.mjs'))) as {
  ownRuns: (env: Record<string, string | undefined>) => string[];
};

/** A runs folder holding each run's `run.json` with its `fromRun`, or no `run.json` for `null`: the folder. */
function runsFolder(runs: Record<string, string | null | undefined>): string {
  const folder = mkdtempSync(join(tmpdir(), 'own-runs-'));
  for (const [run, fromRun] of Object.entries(runs)) {
    mkdirSync(join(folder, run, '10-act', 'call-1', 'out'), { recursive: true });
    if (fromRun === null) continue;
    writeFileSync(
      join(folder, run, 'run.json'),
      JSON.stringify(fromRun === undefined ? { runId: run } : { runId: run, fromRun }),
    );
  }
  return folder;
}

const envFor = (folder: string, run: string) => ({
  RUN_ID: run,
  STAGE_OUT: join(folder, run, '10-act', 'call-1', 'out'),
});

test('a run seeded from a seeded run owns its source and its source’s source, nearest first', () => {
  const folder = runsFolder({ A: undefined, B: 'A', C: 'B' });
  expect(ownRuns(envFor(folder, 'C'))).toEqual(['C', 'B', 'A']);
});

test('a run that was not seeded owns only itself', () => {
  const folder = runsFolder({ A: undefined });
  expect(ownRuns(envFor(folder, 'A'))).toEqual(['A']);
});

test('a source whose run directory is gone is still owned, and the walk stops there', () => {
  const folder = runsFolder({ C: 'B' });
  expect(ownRuns(envFor(folder, 'C'))).toEqual(['C', 'B']);
});

test('a header naming a run already walked ends the walk', () => {
  const folder = runsFolder({ A: 'B', B: 'A' });
  expect(ownRuns(envFor(folder, 'A'))).toEqual(['A', 'B']);
});

test('with no run directory above $STAGE_OUT, only $RUN_ID is owned', () => {
  const folder = runsFolder({ A: null });
  expect(ownRuns(envFor(folder, 'A'))).toEqual(['A']);
});
