// `sail run --workflow <name>`, in process through run(), on copies of the fixture repository: a scheduled workflow
// started by hand and as the watcher dispatches it, the starts that are refused, and a resume of a tick run. Each case
// has a repository of its own: a process opens one run per `.sail/`.
import { expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK, EXIT_REFUSED, EXIT_SUSPENDED } from '../../src/cli/exit-codes';
import { readStatus } from '../../src/engine/run-dir';
import { copyFixture } from '../helpers/fixture';
import { runCaptured } from '../helpers/run-captured';
import { copyRun } from '../helpers/stub-workflow';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const DUE = '2026-09-27T08:30:00.000Z';
const DISPATCHED = 'tick-sweep-01M9X7GAQB2FRHVY6MBDPFBAMW';

const runIds = (repoDir: string): string[] =>
  existsSync(join(repoDir, '.sail-runs'))
    ? readdirSync(join(repoDir, '.sail-runs'))
        .filter((name) => name !== 'fake')
        .sort()
    : [];

/** `sail <argv>` in a copy of the fixture repository, with the runs it left and the first one's header. */
async function sail(argv: string[], prepare: (repo: TempRepo) => void = () => undefined) {
  return withTempRepo(async (repo) => {
    copyFixture(repo.dir);
    prepare(repo);
    const captured = await runCaptured(argv, repo.dir, { env: repo.env });
    const runs = runIds(repo.dir);
    const dir = join(repo.dir, '.sail-runs', runs[0] ?? '');
    const header = runs.length > 0 ? JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) : undefined;
    const status = runs.length > 0 ? readStatus(dir) : undefined;
    return { ...captured, runs, dir, header, status };
  });
}

test('sail run --workflow sweep runs the scheduled workflow to completed, exit 0, from a tick due now via cli', async () => {
  const before = Date.now();
  const ran = await sail(['run', '--workflow', 'sweep']);
  expect({ code: ran.code, stderr: ran.stderr, runs: ran.runs.length }).toEqual({ code: EXIT_OK, stderr: '', runs: 1 });
  expect(ran.runs[0]).toMatch(/^tick-sweep-[0-9A-HJKMNP-TV-Z]{26}$/);
  expect(ran.header.source).toEqual({
    kind: 'tick',
    workflow: 'sweep',
    dueAt: ran.header.source.dueAt,
    via: 'cli',
    forced: [],
  });
  expect(Date.parse(ran.header.source.dueAt)).toBeGreaterThanOrEqual(before - 1_000);
  expect(ran.status).toEqual({ status: 'completed' });
  expect(ran.stdout).toContain('completed');
});

test('the dispatch form runs under the given run id and due time and records via watch', async () => {
  // A dispatched start runs the `.sail/` committed on the default branch.
  const ran = await sail(['run', '--workflow', 'sweep', '--dispatch', DISPATCHED, '--due', DUE], (repo) => {
    repo.git('add', '.sail');
    repo.git('commit', '-q', '-m', 'definitions');
  });
  expect({ code: ran.code, stderr: ran.stderr, runs: ran.runs }).toEqual({
    code: EXIT_OK,
    stderr: '',
    runs: [DISPATCHED],
  });
  expect(ran.header.source).toEqual({ kind: 'tick', workflow: 'sweep', dueAt: DUE, via: 'watch', forced: [] });
});

test.each([
  [['FAKE-1', '--workflow', 'sweep'], 'accepts tick, and FAKE-1 is a ticket'],
  [['#1', '--workflow', 'sweep'], 'accepts tick, and #1 is a pull request'],
  [['run', '--workflow', 'ticket-to-pr'], "its intake 'ticket' accepts ticket, and a tick is no ticket"],
  [['run', '--workflow', 'sweep', '--due', DUE], '--due needs --dispatch'],
  [['run', '--workflow', 'sweep', '--due', 'soon', '--dispatch', DISPATCHED], "--due 'soon' is not an ISO time"],
  [['run', '--workflow', 'sweep', '--from-run', 'x', '--stage', 'look'], "--workflow and --from-run can't be combined"],
  [['run', '--workflow', 'sweep', '--dry-run'], 'unknown argument'],
])('sail %p is refused with exit 3 and leaves no run directory', async (argv, why) => {
  const ran = await sail(argv);
  expect({ code: ran.code, runs: ran.runs }).toEqual({ code: EXIT_REFUSED, runs: [] });
  expect(ran.stderr).toContain(why);
});

test('sail run --workflow sweep --until look suspends the tick run, and sail resume completes it', async () => {
  await withTempRepo(async (repo) => {
    copyFixture(repo.dir);
    const first = await runCaptured(['run', '--workflow', 'sweep', '--until', 'look'], repo.dir, { env: repo.env });
    const [runId = ''] = runIds(repo.dir);
    expect({ code: first.code, stdout: first.stdout.includes(`resume it with: sail resume ${runId}`) }).toEqual({
      code: EXIT_SUSPENDED,
      stdout: true,
    });
    const resumed = await runCaptured(['resume', runId], repo.dir, { env: repo.env });
    expect({ code: resumed.code, stderr: resumed.stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(readStatus(join(repo.dir, '.sail-runs', runId))).toEqual({ status: 'completed' });
  });
});

test('sail run --from-run a tick run is refused with exit 3, saying it started from a tick', async () => {
  await withTempRepo(async (source) => {
    copyFixture(source.dir);
    const first = await runCaptured(['run', '--workflow', 'sweep'], source.dir, { env: source.env });
    expect(first.code).toBe(EXIT_OK);
    const [runId = ''] = runIds(source.dir);
    // A process opens one run per .sail/, so the seeded start is made in a copy.
    await withTempRepo(async (repo) => {
      copyRun(source.dir, repo.dir);
      const seeded = await runCaptured(['run', '--from-run', runId, '--stage', 'look'], repo.dir, { env: repo.env });
      expect({ code: seeded.code, runs: runIds(repo.dir) }).toEqual({ code: EXIT_REFUSED, runs: [runId] });
      expect(seeded.stderr).toContain('started from a tick');
    });
  });
});
