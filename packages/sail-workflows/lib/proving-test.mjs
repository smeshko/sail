// Whether a test of the change fails without the fix. Run in a workspace: takes the `test/**/*.test.ts` files the branch
// changed (against the base branch: origin/staging, or the bound `baseBranch`'s) as the tests and every other changed
// path as the fix, puts the fix back to its merge-base content in a scratch worktree, and runs the tests there. Prints
// `{ ok, tests, reason }` as its last line:
// ok when they failed without the fix, naming a failing test, so they prove it. Exits 1 when they passed, when the
// launcher failed naming no test, or when there is no test or no fix.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { baseBranch } from './repository.mjs';

const BASE = `origin/${baseBranch()}`;
const bun = process.env.SAIL_BUN ?? 'bun';

function git(args, cwd = process.cwd()) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr.trim()}`);
  return result.stdout;
}

function finish(ok, tests, reason) {
  console.log(JSON.stringify({ ok, tests, reason }));
  process.exit(ok ? 0 : 1);
}

// `-z` lists every name unquoted; with `--no-renames` a status is one letter and one name.
const fields = git(['diff', '--name-status', '--no-renames', '-z', `${BASE}...HEAD`])
  .split('\0')
  .filter(Boolean);
const changed = [];
for (let i = 0; i + 1 < fields.length; i += 2) changed.push({ status: fields[i], path: fields[i + 1] });
const root = git(['rev-parse', '--show-toplevel']).trim();
const tests = changed
  .filter((each) => /^test\/.*\.test\.ts$/.test(each.path) && each.status !== 'D' && existsSync(join(root, each.path)))
  .map((each) => each.path);
const fix = changed.filter((each) => !each.path.startsWith('test/')).map((each) => each.path);
if (tests.length === 0) finish(false, tests, 'the change has no test file under test/');
if (fix.length === 0) finish(false, tests, 'the change has no fix outside test/');

const mergeBase = git(['merge-base', 'HEAD', BASE]).trim();
const scratch = process.env.TMPDIR ?? tmpdir();
let verdict;
const dir = mkdtempSync(join(scratch, 'sail-proving-test-'));
try {
  git(['worktree', 'add', '--detach', dir, 'HEAD']);
  for (const path of fix) {
    const onBase = spawnSync('git', ['cat-file', '-e', `${mergeBase}:${path}`]).status === 0;
    if (onBase) git(['restore', `--source=${mergeBase}`, '--worktree', '--staged', '--', path], dir);
    else rmSync(join(dir, path), { force: true });
  }
  const installed = spawnSync(bun, ['install', '--frozen-lockfile'], { cwd: dir, encoding: 'utf8' });
  if (installed.status !== 0) throw new Error(`bun install in the scratch worktree: ${installed.stderr.trim()}`);
  const ran = spawnSync(bun, ['scripts/test.ts', ...tests], { cwd: dir, encoding: 'utf8' });
  if (ran.status === null) throw new Error('the tests without the fix were ended by a signal');
  // A non-zero exit proves the fix only when Bun named a failing test: the launcher also exits non-zero having run
  // none, as when it gives up waiting for the gate lock (exit 2), as validate's rerun reads it.
  const named = `${ran.stdout}\n${ran.stderr}`.split('\n').some((line) => line.startsWith('(fail) '));
  verdict =
    ran.status === 0
      ? [false, 'the changed tests pass without the fix']
      : named
        ? [true, 'the changed tests fail without the fix']
        : [false, `the test launcher exited ${ran.status} naming no failing test, so it ran none to prove the fix`];
} finally {
  spawnSync('git', ['worktree', 'remove', '--force', dir]);
  rmSync(dir, { recursive: true, force: true });
}
finish(verdict[0], tests, verdict[1]);
