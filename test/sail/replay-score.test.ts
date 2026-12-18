// The replay set's pure half: reading a set and its cap, and scoring a set replay's trials.
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..');

interface Entry {
  id: string;
  stage: string;
  recorded: { outcome: string; costUsd: number };
  runId: string;
  expected: { outcome: string; output: unknown };
}
interface Result {
  id: string;
  outcome: string;
  costUsd: number;
  agrees: boolean;
}
interface Scores {
  agreement: { agreeing: number; total: number };
  passRate: { passing: number; total: number };
  perRun: { usd: number; runs: number };
}
const set = (await import(join(ROOT, 'scripts', 'replay', 'set.mjs'))) as {
  SET_DIR: string;
  CAP_FILE: string;
  readSet(dir: string): { entries?: Entry[]; problem?: string };
  readCap(dir: string): { maxUsd?: number; problem?: string };
};
const score = (await import(join(ROOT, 'scripts', 'replay', 'score.mjs'))) as {
  estimate(entries: { recorded: { costUsd: number } }[], trials: number): number;
  overEstimate(estimate: number, cap: number): boolean;
  remaining(cap: number, spent: number): number;
  score(entries: { runId: string }[], results: Result[], trials: number): Scores;
  formatScores(scores: Scores): string[];
  notClean(which: string, detail: string): string;
  usd(n: number): string;
  verdicts(stage: string, output: unknown): Record<string, unknown>;
};

const entryJson = (id: string, runId = 'pr-1', costUsd = 1) => ({
  stage: 'judge',
  origin: 'packages/sail-workflows/stages/judge',
  workflow: 'review',
  kind: 'agent',
  runId,
  key: 'judge#1',
  call: 1,
  commit: 'a'.repeat(40),
  recorded: { outcome: 'done', costUsd },
  id,
});

function writeSet(entries: Record<string, { entry?: unknown; expected?: unknown; files?: Record<string, string> }>) {
  const dir = mkdtempSync(join(tmpdir(), 'replay-set-'));
  for (const [id, parts] of Object.entries(entries)) {
    mkdirSync(join(dir, id, 'in'), { recursive: true });
    if (parts.entry !== undefined) writeFileSync(join(dir, id, 'entry.json'), JSON.stringify(parts.entry));
    if (parts.expected !== undefined) writeFileSync(join(dir, id, 'expected.json'), JSON.stringify(parts.expected));
    for (const [name, text] of Object.entries(parts.files ?? { 'diff.patch': 'x' }))
      writeFileSync(join(dir, id, 'in', name), text);
  }
  return dir;
}
const good = (id: string, runId?: string, cost?: number) => ({
  entry: (({ id: _, ...rest }) => rest)(entryJson(id, runId, cost)),
  expected: { outcome: 'done', output: { verdict: 'ok' } },
});

test('score gives the agreement, pass rate and cost per run of four trials from two runs', () => {
  const entries = [{ runId: 'pr-1' }, { runId: 'pr-1' }, { runId: 'pr-2' }, { runId: 'pr-2' }];
  const results = [
    { id: 'a', outcome: 'done', costUsd: 1, agrees: true },
    { id: 'b', outcome: 'done', costUsd: 1, agrees: true },
    { id: 'c', outcome: 'done', costUsd: 1, agrees: true },
    { id: 'd', outcome: 'passed', costUsd: 1, agrees: false },
  ];
  const scores = score.score(entries, results, 1);
  expect(scores.agreement).toEqual({ agreeing: 3, total: 4 });
  expect(scores.passRate).toEqual({ passing: 4, total: 4 });
  expect(scores.perRun).toEqual({ usd: 2, runs: 2 });
  expect(score.formatScores(scores)).toEqual([
    'agreement 3/4 (75%)',
    'pass rate 4/4 (100%)',
    '$ per run $2.0000 (2 runs)',
  ]);
});

test('score divides the cost per run by the trials per entry', () => {
  const entries = [{ runId: 'pr-1' }, { runId: 'pr-2' }];
  const results = [
    { id: 'a', outcome: 'done', costUsd: 1, agrees: true },
    { id: 'a', outcome: 'done', costUsd: 1, agrees: true },
    { id: 'b', outcome: 'done', costUsd: 1, agrees: true },
    { id: 'b', outcome: 'done', costUsd: 1, agrees: true },
  ];
  expect(score.score(entries, results, 2).perRun).toEqual({ usd: 1, runs: 2 });
});

test('a hand-built entry is no review run, so it leaves the cost per run as the recorded runs give it', () => {
  const entries = [{ runId: 'pr-1' }, { runId: 'pr-2' }, { runId: 'synthetic-catch' }, { runId: 'synthetic-catch' }];
  const results = [
    { id: 'a', outcome: 'done', costUsd: 1, agrees: true },
    { id: 'b', outcome: 'done', costUsd: 1, agrees: true },
    { id: 'c', outcome: 'passed', costUsd: 0, agrees: true },
    { id: 'd', outcome: 'passed', costUsd: 0, agrees: true },
  ];
  expect(score.score(entries, results, 1).perRun).toEqual({ usd: 1, runs: 2 });
});

test('a result that differs lowers the agreement and leaves the pass rate', () => {
  const entries = [{ runId: 'pr-1' }, { runId: 'pr-1' }];
  const same = [
    { id: 'a', outcome: 'done', costUsd: 0, agrees: true },
    { id: 'b', outcome: 'done', costUsd: 0, agrees: true },
  ];
  const differs = [same[0] as Result, { ...(same[1] as Result), agrees: false }];
  const before = score.score(entries, same, 1);
  const after = score.score(entries, differs, 1);
  expect(after.agreement.agreeing).toBe(before.agreement.agreeing - 1);
  expect(after.passRate).toEqual(before.passRate);
});

test('a trial that ends blocked or failed is not a pass', () => {
  const scores = score.score(
    [{ runId: 'pr-1' }, { runId: 'pr-1' }],
    [
      { id: 'a', outcome: 'blocked', costUsd: 0, agrees: false },
      { id: 'b', outcome: 'failed', costUsd: 0, agrees: false },
    ],
    1,
  );
  expect(scores.passRate).toEqual({ passing: 0, total: 2 });
});

test('the singular run reads (1 runs) as one run', () => {
  const lines = score.formatScores({
    agreement: { agreeing: 0, total: 0 },
    passRate: { passing: 0, total: 0 },
    perRun: { usd: 0.5, runs: 1 },
  });
  expect(lines).toEqual(['agreement 0/0 (0%)', 'pass rate 0/0 (0%)', '$ per run $0.5000 (1 run)']);
});

test('estimate is the recorded cost times the trials, and overEstimate holds only past the cap', () => {
  const entries = [{ recorded: { costUsd: 1.5 } }, { recorded: { costUsd: 0.5 } }];
  expect(score.estimate(entries, 3)).toBe(6);
  expect(score.overEstimate(6, 6)).toBe(false);
  expect(score.overEstimate(6.01, 6)).toBe(true);
  expect(score.remaining(10, 4)).toBe(6);
  expect(score.remaining(10, 12)).toBe(0);
});

test('notClean prints each of the three reasons in the line format', () => {
  expect(score.notClean('would pass the cap', 'estimate $3.0000 over cap $2.0000')).toBe(
    'replay: not clean: would pass the cap: estimate $3.0000 over cap $2.0000',
  );
  expect(score.notClean('passed the cap', 'spent $3.0000')).toBe('replay: not clean: passed the cap: spent $3.0000');
  expect(score.notClean('cannot finish', 'pr-1-judge-1 ended error')).toBe(
    'replay: not clean: cannot finish: pr-1-judge-1 ended error',
  );
  expect(score.usd(1.5)).toBe('$1.5000');
});

test('readSet returns the entries sorted by id, each with its expected result', () => {
  const dir = writeSet({ 'pr-2-judge-1': good('pr-2-judge-1'), 'pr-1-judge-1': good('pr-1-judge-1') });
  const read = set.readSet(dir);
  expect(read.problem).toBeUndefined();
  expect(read.entries?.map((entry) => entry.id)).toEqual(['pr-1-judge-1', 'pr-2-judge-1']);
  expect(read.entries?.[0]?.expected).toEqual({ outcome: 'done', output: { verdict: 'ok' } });
});

test('readSet names the entry and the fault for each malformed case', () => {
  const noEntry = writeSet({ 'pr-1-judge-1': { expected: { outcome: 'done', output: {} } } });
  expect(set.readSet(noEntry).problem).toBe('pr-1-judge-1: no entry.json');

  const noField = writeSet({
    'pr-1-judge-1': { entry: { ...good('x').entry, commit: undefined }, expected: good('x').expected },
  });
  expect(set.readSet(noField).problem).toBe('pr-1-judge-1: entry.json has no commit');

  const noExpected = writeSet({ 'pr-1-judge-1': { entry: good('x').entry } });
  expect(set.readSet(noExpected).problem).toBe('pr-1-judge-1: no expected.json');

  const badExpected = writeSet({ 'pr-1-judge-1': { entry: good('x').entry, expected: { outcome: 'done' } } });
  expect(set.readSet(badExpected).problem).toBe('pr-1-judge-1: expected.json needs an outcome and an output');

  const emptyIn = writeSet({ 'pr-1-judge-1': { ...good('x'), files: {} } });
  expect(set.readSet(emptyIn).problem).toBe('pr-1-judge-1: in/ is empty');

  const wrongId = writeSet({
    'pr-1-judge-1': { entry: { ...good('x').entry, id: 'other' }, expected: good('x').expected },
  });
  expect(set.readSet(wrongId).problem).toBe('pr-1-judge-1: entry.json id other is not the folder name');

  expect(set.readSet(join(tmpdir(), 'no-such-replay-set')).problem).toBe(
    `no replay set at ${join(tmpdir(), 'no-such-replay-set')}`,
  );
});

test('readCap returns the cap, and names the file and the fault for a bad one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'replay-cap-'));
  expect(set.readCap(dir).problem).toBe(`no ${set.CAP_FILE} in ${dir}`);
  writeFileSync(join(dir, set.CAP_FILE), 'nope');
  expect(set.readCap(dir).problem).toBe(`${set.CAP_FILE} is not JSON`);
  writeFileSync(join(dir, set.CAP_FILE), JSON.stringify({ maxUsd: 0 }));
  expect(set.readCap(dir).problem).toBe(`${set.CAP_FILE} needs a positive maxUsd`);
  writeFileSync(join(dir, set.CAP_FILE), JSON.stringify({ maxUsd: 12 }));
  expect(set.readCap(dir)).toEqual({ maxUsd: 12 });
});

test("verdicts reads jev-fix's clear verdict from its note, and gives none for another stage", () => {
  const asked = { asked: true, threshold: 0.8, answers: [{ id: 'R1', yes: 0.9 }] };
  expect(score.verdicts('jev-fix', { ...asked, note: '' })).toEqual({ clear: true });
  expect(score.verdicts('jev-fix', { ...asked, note: 'not every finding is a clear yes (from 0.95)' })).toEqual({
    clear: false,
  });
  expect(score.verdicts('jev-fix', { ...asked, asked: false, note: '' })).toEqual({ clear: false });
  expect(score.verdicts('leak-check', { note: '' })).toEqual({});
});
