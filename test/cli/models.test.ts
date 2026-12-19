// `sail models`, in process through run(): the fixture's `.sail/` with its `models` rewritten, beside copies of the golden
// run (claude-sonnet-5: 3 sessions, $0.82; claude-opus-5-5: 2 sessions, $0.53) or a fake run of `FAKE-1`.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK, EXIT_REFUSED } from '../../src/cli/exit-codes';
import { copyFixture, edit } from '../helpers/fixture';
import { copyGoldenRun } from '../helpers/golden-run';
import { runCaptured } from '../helpers/run-captured';
import { withTempRepo } from '../helpers/temp-repo';

const MODELS = 'models: { default: claude-sonnet-5, deep: claude-opus-5-5 }';
const HEADER = ['alias', 'model', 'backups', 'effort', 'tier', 'grade', 'price', 'sessions', 'cost', 'note'];

/** The fixture's `.sail/` in `repoDir`, its `models` line replaced by `models`. */
function withModels(repoDir: string, models: string): string {
  const sail = copyFixture(repoDir);
  edit(sail, 'project.yaml', MODELS, models);
  return sail;
}

/** The rows of `stdout`, each split on its runs of two or more spaces. */
const rowsOf = (stdout: string) =>
  stdout
    .trimEnd()
    .split('\n')
    .map((line) => line.split(/ {2,}/));

const STACK = [
  'models:',
  '  default: { model: claude-sonnet-5, effort: medium, rank: S, note: everyday work }',
  '  deep: { model: claude-opus-5-5, effort: high, rank: S+, note: planning, price: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 3 } }',
  '  quick: { model: claude-haiku-5-5, rank: A }',
  '  spare: { model: spare-model, backups: [claude-sonnet-5, other] }',
  '  alpha: alpha-model',
].join('\n');

test('sail models prints a row per alias by tier and grade, aliases with none last by name, with every cell and the golden run sessions and cost', async () => {
  await withTempRepo(async (repo) => {
    withModels(repo.dir, STACK);
    copyGoldenRun(repo.dir);
    const { code, stdout, stderr } = await runCaptured(['models'], repo.dir);
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(rowsOf(stdout)).toEqual([
      HEADER,
      ['deep', 'claude-opus-5-5', '-', 'high', 'sota', 'S+', '1/2/0.5/3', '2', '$0.53', 'planning'],
      ['default', 'claude-sonnet-5', '-', 'medium', 'sota', 'S', '-', '3', '$0.82', 'everyday work'],
      ['quick', 'claude-haiku-5-5', '-', '-', 'workhorse', 'A', '-', '0', '$0.00', '-'],
      ['alpha', 'alpha-model', '-', '-', '-', '-', '-', '0', '$0.00', '-'],
      ['spare', 'spare-model', 'claude-sonnet-5, other', '-', '-', '-', '-', '0', '$0.00', '-'],
    ]);
  });
});

test('a model no alias names gets a row of its own after the aliases, with - as its alias', async () => {
  await withTempRepo(async (repo) => {
    withModels(repo.dir, 'models: { default: claude-sonnet-5 }');
    copyGoldenRun(repo.dir);
    const { stdout } = await runCaptured(['models'], repo.dir);
    expect(rowsOf(stdout)).toEqual([
      HEADER,
      ['default', 'claude-sonnet-5', '-', '-', '-', '-', '-', '3', '$0.82', '-'],
      ['-', 'claude-opus-5-5', '-', '-', '-', '-', '-', '2', '$0.53', '-'],
    ]);
  });
});

test('two aliases on one model id give the sessions and cost to the first in listing order', async () => {
  await withTempRepo(async (repo) => {
    const models = [
      'models:',
      '  zeta: { model: claude-sonnet-5, rank: B }',
      '  beta: { model: claude-sonnet-5, rank: B }',
    ].join('\n');
    withModels(repo.dir, models);
    copyGoldenRun(repo.dir);
    const { stdout } = await runCaptured(['models'], repo.dir);
    const rows = rowsOf(stdout).map((row) => [row[0], row[7], row[8]]);
    expect(rows).toEqual([
      ['alias', 'sessions', 'cost'],
      ['beta', '3', '$0.82'],
      ['zeta', '0', '$0.00'],
      ['-', '2', '$0.53'],
    ]);
  });
});

test('--since in the future counts no run: every row shows 0 sessions and $0.00, and the stack is still printed', async () => {
  await withTempRepo(async (repo) => {
    withModels(repo.dir, STACK);
    copyGoldenRun(repo.dir);
    const { code, stdout } = await runCaptured(['models', '--since', '2999-01-01'], repo.dir);
    expect(code).toBe(EXIT_OK);
    const rows = rowsOf(stdout).slice(1);
    expect(rows.map((row) => row[0])).toEqual(['deep', 'default', 'quick', 'alpha', 'spare']);
    expect(rows.map((row) => [row[7], row[8]])).toEqual(Array(5).fill(['0', '$0.00']));
  });
});

test('--since narrows the runs as sail cost does, by the clock it is given', async () => {
  await withTempRepo(async (repo) => {
    withModels(repo.dir, MODELS);
    copyGoldenRun(repo.dir, { startedAt: '2026-09-20T00:00:00.000Z' });
    copyGoldenRun(repo.dir, { runId: 'FAKE-2-01M3C0Q5ZJ3K8T1V9XRJ5KWD3P', startedAt: '2026-09-29T00:00:00.000Z' });
    const now = () => new Date('2026-09-30T00:00:00Z');
    const all = await runCaptured(['models'], repo.dir, { now });
    expect(rowsOf(all.stdout).map((row) => row[7])).toEqual(['sessions', '4', '6']);
    const recent = await runCaptured(['models', '--since', '2d'], repo.dir, { now });
    expect(rowsOf(recent.stdout).map((row) => row[7])).toEqual(['sessions', '2', '3']);
    const bad = await runCaptured(['models', '--since', 'soon'], repo.dir, { now });
    expect(bad.code).toBe(EXIT_REFUSED);
    expect(bad.stderr).toStartWith("sail models: --since 'soon'");
  });
});

test('with no runs the stack is printed with 0 sessions and $0.00', async () => {
  await withTempRepo(async (repo) => {
    withModels(repo.dir, MODELS);
    const { code, stdout } = await runCaptured(['models'], repo.dir);
    expect(code).toBe(EXIT_OK);
    expect(rowsOf(stdout)).toEqual([
      HEADER,
      ['deep', 'claude-opus-5-5', '-', '-', '-', '-', '-', '0', '$0.00', '-'],
      ['default', 'claude-sonnet-5', '-', '-', '-', '-', '-', '0', '$0.00', '-'],
    ]);
  });
});

test('a broken project.yaml is refused with exit 3, naming the issue, and a directory with no .sail/ is refused', async () => {
  await withTempRepo(async (repo) => {
    withModels(repo.dir, 'models: { default: { model: m, rank: 2 } }');
    const { code, stdout, stderr } = await runCaptured(['models'], repo.dir);
    expect({ code, stdout }).toEqual({ code: EXIT_REFUSED, stdout: '' });
    expect(stderr).toContain('/models/default/rank must be a grade: S+, S, A, B, C or D');
  });
  await withTempRepo(async (repo) => {
    withModels(repo.dir, 'models: { default: { model: m, rank: s } }');
    const { code, stderr } = await runCaptured(['models'], repo.dir);
    expect(code).toBe(EXIT_REFUSED);
    expect(stderr).toContain('/models/default/rank must be a grade: S+, S, A, B, C or D');
  });
  await withTempRepo(async (repo) => {
    const { code, stderr } = await runCaptured(['models'], repo.dir);
    expect(code).toBe(EXIT_REFUSED);
    expect(stderr).toStartWith('sail models:');
  });
});

test('the usage lists sail models', async () => {
  const { stdout } = await runCaptured(['--help']);
  expect(stdout).toContain('sail models [--since <7d|YYYY-MM-DD|today>]');
});

test('after a fake run, each alias row holds the sessions and cost of the run summary, and a priced alias costs at its price', async () => {
  await withTempRepo(async (repo) => {
    const models = [
      'models:',
      '  default: { model: claude-sonnet-5, rank: S, note: everyday work }',
      '  deep: { model: claude-opus-5-5, rank: S+, note: planning, price: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } }',
    ].join('\n');
    withModels(repo.dir, models);
    const run = await runCaptured(['FAKE-1'], repo.dir);
    expect([run.code, run.stderr]).toEqual([EXIT_OK, '']);
    const runs = join(repo.dir, '.sail-runs');
    const [id = ''] = readdirSync(runs).filter((name) => name !== 'fake');
    const summary = JSON.parse(readFileSync(join(runs, id, 'summary.json'), 'utf8')) as {
      calls: { key: string; costUsd?: number }[];
    };
    const cost = (key: string) => summary.calls.find((call) => call.key === key)?.costUsd ?? 0;
    expect(cost('spec#1')).toBe(0.02815);
    const deep = cost('spec#1') + cost('self-review#1');
    const { stdout } = await runCaptured(['models'], repo.dir);
    const rows = rowsOf(stdout);
    expect(rows.map((row) => row[0])).toEqual(['alias', 'deep', 'default']);
    expect(rows[1]?.slice(1, 7)).toEqual(['claude-opus-5-5', '-', '-', 'sota', 'S+', '1/1/1/1']);
    expect(rows[1]?.[7]).toBe('2');
    expect(rows[1]?.[8]).toBe(`$${deep.toFixed(2)}`);
    expect(Number(rows[2]?.[7])).toBeGreaterThanOrEqual(1);
    expect(rows[1]?.[9]).toBe('planning');
  });
}, 90_000);
