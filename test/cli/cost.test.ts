// `sail cost`, in process through run(): copies of the golden run in a temp repository, beside a `.sail/` with nothing in
// it, since the command never reads project.yaml.
import { expect, test } from 'bun:test';
import { appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK, EXIT_REFUSED } from '../../src/cli/exit-codes';
import { copyGoldenRun, emptySailDir } from '../helpers/golden-run';
import { runCaptured } from '../helpers/run-captured';
import { withTempRepo } from '../helpers/temp-repo';

const text = (...lines: string[]) => lines.map((line) => `${line}\n`).join('');
const MERGED = `${JSON.stringify({ type: 'codehost:merged', number: 12, method: 'squash', sha: 'abc' })}\n`;
const RUN_2 = 'FAKE-2-01M3C0Q5ZJ3K8T1V9XRJ5KWD3P';

const TABLES = [
  'workflow      runs  cost   share  p10    p50    p90',
  'ticket-to-pr  1     $1.35  100%   $1.35  $1.35  $1.35',
  '',
  'stage                     calls  cost   $/call  turns/call',
  'ticket-to-pr implement    2      $0.71  $0.36   4.5',
  'ticket-to-pr spec         1      $0.31  $0.31   4.0',
  'ticket-to-pr self-review  1      $0.22  $0.22   4.0',
  'ticket-to-pr publish      1      $0.10  $0.10   4.0',
  '',
  'model            sessions  cost   share',
  'claude-sonnet-5  3         $0.82  60%',
  'claude-opus-5-5  2         $0.53  40%',
];

test('sail cost over the golden run prints its figures', async () => {
  await withTempRepo(async (repo) => {
    emptySailDir(repo.dir);
    copyGoldenRun(repo.dir);
    const { code, stdout, stderr } = await runCaptured(['cost'], repo.dir);
    expect(stderr).toBe('');
    expect(code).toBe(EXIT_OK);
    expect(stdout).toBe(
      text(
        'runs                     1 run, 2026-09-25 to 2026-09-25',
        'total                    $1.35',
        'merged                   0 pull requests (merged by sail; a merge made on the code host is not counted)',
        'per merged pull request  n/a',
        '',
        ...TABLES,
      ),
    );
  });
});

test('a codehost:merged in a run makes the per-pull-request figure the total', async () => {
  await withTempRepo(async (repo) => {
    emptySailDir(repo.dir);
    appendFileSync(join(copyGoldenRun(repo.dir), 'events.ndjson'), MERGED);
    const { stdout } = await runCaptured(['cost'], repo.dir);
    expect(stdout).toContain('merged                   1 pull request (merged by sail');
    expect(stdout).toContain('per merged pull request  $1.35\n');
  });
});

test('--since leaves out a run started before the window, by the clock it is given', async () => {
  await withTempRepo(async (repo) => {
    emptySailDir(repo.dir);
    copyGoldenRun(repo.dir, { startedAt: '2026-09-20T00:00:00.000Z' });
    copyGoldenRun(repo.dir, { runId: RUN_2, startedAt: '2026-09-29T00:00:00.000Z' });
    const now = () => new Date('2026-09-30T00:00:00Z');
    const { stdout } = await runCaptured(['cost', '--since', '2d'], repo.dir, { now });
    expect(stdout).toContain('runs                     1 run, 2026-09-29 to 2026-09-29\n');
    expect(stdout).toContain('total                    $1.35\n');
    const none = await runCaptured(['cost', '--since', '1h'], repo.dir, { now });
    expect(none.stdout).toBe('no runs in .sail-runs/ since 2026-09-29T23:00:00.000Z\n');
  });
});

test("sail cost --since today counts only today's runs", async () => {
  await withTempRepo(async (repo) => {
    emptySailDir(repo.dir);
    const now = new Date(2026, 8, 30, 12);
    copyGoldenRun(repo.dir, { startedAt: new Date(2026, 8, 29, 23, 0).toISOString() });
    copyGoldenRun(repo.dir, { runId: RUN_2, startedAt: new Date(2026, 8, 30, 1, 0).toISOString() });
    const { stdout, code } = await runCaptured(['cost', '--since', 'today'], repo.dir, { now: () => now });
    expect(code).toBe(0);
    expect(stdout).toContain('runs                     1 run,');
    expect(stdout).toContain('total                    $1.35\n');
  });
});

test('--workflow of a name no run has says so and exits 0', async () => {
  await withTempRepo(async (repo) => {
    emptySailDir(repo.dir);
    copyGoldenRun(repo.dir);
    expect(await runCaptured(['cost', '--workflow', 'other'], repo.dir)).toEqual({
      code: EXIT_OK,
      stdout: 'no runs in .sail-runs/ for workflow other\n',
      stderr: '',
    });
    expect((await runCaptured(['cost', '--workflow', 'ticket-to-pr'], repo.dir)).stdout).toContain('total  ');
  });
});

test('--top 1 prints one stage row and says how many more there are', async () => {
  await withTempRepo(async (repo) => {
    emptySailDir(repo.dir);
    copyGoldenRun(repo.dir);
    const { stdout } = await runCaptured(['cost', '--top', '1'], repo.dir);
    expect(stdout).toContain(
      text(
        'stage                   calls  cost   $/call  turns/call',
        'ticket-to-pr implement  2      $0.71  $0.36   4.5',
        'and 3 more: --top 4 lists them',
      ),
    );
    expect(stdout).not.toContain('ticket-to-pr spec');
  });
});

test('a run with no events file is counted as skipped, and the exit is 0', async () => {
  await withTempRepo(async (repo) => {
    emptySailDir(repo.dir);
    copyGoldenRun(repo.dir);
    rmSync(join(copyGoldenRun(repo.dir, { runId: RUN_2 }), 'events.ndjson'));
    const { code, stdout } = await runCaptured(['cost'], repo.dir);
    expect(code).toBe(EXIT_OK);
    expect(stdout).toContain("skipped                  1 run whose events can't be read\n");
    expect(stdout).toContain('total                    $1.35\n');
  });
});

test("counts a run whose events can't be read as skipped, and says so when nothing else counts", async () => {
  await withTempRepo(async (repo) => {
    emptySailDir(repo.dir);
    rmSync(join(copyGoldenRun(repo.dir), 'events.ndjson'));
    expect((await runCaptured(['cost'], repo.dir)).stdout).toBe(
      text('no runs in .sail-runs/', "skipped  1 run whose events can't be read"),
    );
  });
});

test.each([
  [['cost', '--since', 'soon'], '--since'],
  [['cost', '--top', '0'], '--top'],
  [['cost', '--top', '2.5'], '--top'],
])('%p is refused with exit 3', async (argv, bad) => {
  await withTempRepo(async (repo) => {
    emptySailDir(repo.dir);
    const { code, stdout, stderr } = await runCaptured(argv, repo.dir);
    expect(code).toBe(EXIT_REFUSED);
    expect(stdout).toBe('');
    expect(stderr).toStartWith('sail cost:');
    expect(stderr).toContain(bad);
  });
});

test('sail cost in a directory with no .sail/ is refused', async () => {
  await withTempRepo(async (repo) => {
    const { code, stdout, stderr } = await runCaptured(['cost'], repo.dir);
    expect(code).toBe(EXIT_REFUSED);
    expect(stdout).toBe('');
    expect(stderr).toStartWith('sail cost:');
  });
});

test('the usage lists sail cost', async () => {
  const { stdout } = await runCaptured(['--help']);
  expect(stdout).toContain('sail cost [--since <7d|YYYY-MM-DD|today>] [--workflow <name>] [--top <n>]');
});
