// proving-test.mjs run in a repository with an `origin/staging` ref and a branch commit, with a stub standing in for Bun.
import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '..', '..');
const SCRIPT = join(ROOT, 'packages', 'sail-workflows', 'lib', 'proving-test.mjs');

function write(repo: TempRepo, path: string, text: string) {
  mkdirSync(join(repo.dir, path, '..'), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
  repo.git('add', path);
}

/** A repository whose base holds src/fix.ts, and whose branch changes it and adds test/fix.test.ts. */
function branch(
  repo: TempRepo,
  files: Record<string, string> = { 'src/fix.ts': 'fixed\n', 'test/fix.test.ts': 'test\n' },
) {
  write(repo, 'src/fix.ts', 'broken\n');
  repo.git('commit', '-q', '-m', 'base');
  repo.git('update-ref', 'refs/remotes/origin/staging', 'HEAD');
  for (const [path, text] of Object.entries(files)) write(repo, path, text);
  repo.git('commit', '-q', '-m', 'fix');
}

/**
 * A Bun stand-in: `install` exits 0, a test run records what the scratch worktree held, prints `(fail)` lines for a
 * failing exit unless `named` is false, and exits `testExit`.
 */
function stub(repo: TempRepo, testExit: number, named = true): { bun: string; seen: string } {
  const bun = join(repo.home, 'bun-stub.sh');
  const seen = join(repo.home, 'seen');
  writeFileSync(
    bun,
    `#!/bin/sh\nif [ "$1" = "install" ]; then exit 0; fi\n{ pwd; cat src/fix.ts; cat test/fix.test.ts; echo "$@"; } > ${JSON.stringify(seen)}\n${testExit !== 0 && named ? 'echo "(fail) fix > works [1.00ms]"\n' : ''}exit ${testExit}\n`,
  );
  chmodSync(bun, 0o755);
  return { bun, seen };
}

function run(repo: TempRepo, bun: string) {
  const tmp = join(repo.home, 'tmp');
  mkdirSync(tmp, { recursive: true });
  const child = Bun.spawnSync([process.execPath, SCRIPT], {
    cwd: repo.dir,
    env: { ...repo.env, SAIL_BUN: bun, TMPDIR: tmp },
  });
  const lines = child.stdout.toString().trim().split('\n');
  return {
    code: child.exitCode,
    out: JSON.parse(lines.at(-1) ?? '{}') as { ok: boolean; tests: string[]; reason: string },
  };
}

test('a test run that fails without the fix exits 0 with ok and the changed test files', async () => {
  await withTempRepo(async (repo) => {
    branch(repo);
    const { bun } = stub(repo, 1);
    const { code, out } = run(repo, bun);
    expect(code).toBe(0);
    expect(out.ok).toBe(true);
    expect(out.tests).toEqual(['test/fix.test.ts']);
  });
});

test('a test run that passes without the fix exits 1 with "the changed tests pass without the fix"', async () => {
  await withTempRepo(async (repo) => {
    branch(repo);
    const { bun } = stub(repo, 0);
    const { code, out } = run(repo, bun);
    expect(code).toBe(1);
    expect(out).toEqual({ ok: false, tests: ['test/fix.test.ts'], reason: 'the changed tests pass without the fix' });
  });
});

test('a test run that exits non-zero naming no failing test, as a refused launcher does, exits 1 and proves nothing', async () => {
  await withTempRepo(async (repo) => {
    branch(repo);
    const { bun } = stub(repo, 2, false);
    const { code, out } = run(repo, bun);
    expect(code).toBe(1);
    expect(out).toEqual({
      ok: false,
      tests: ['test/fix.test.ts'],
      reason: 'the test launcher exited 2 naming no failing test, so it ran none to prove the fix',
    });
  });
});

test('a change with no test file exits 1 and says so, without running the stub', async () => {
  await withTempRepo(async (repo) => {
    branch(repo, { 'src/fix.ts': 'fixed\n' });
    const { bun, seen } = stub(repo, 1);
    const { code, out } = run(repo, bun);
    expect(code).toBe(1);
    expect(out.ok).toBe(false);
    expect(out.reason).toBe('the change has no test file under test/');
    expect(existsSync(seen)).toBe(false);
  });
});

test('the scratch worktree holds the base content of the fix and the head content of the test, then is gone', async () => {
  await withTempRepo(async (repo) => {
    branch(repo);
    const { bun, seen } = stub(repo, 1);
    run(repo, bun);
    const [dir, fix, test, args] = readFileSync(seen, 'utf8').split('\n');
    expect(fix).toBe('broken');
    expect(test).toBe('test');
    expect(args).toBe('scripts/test.ts test/fix.test.ts');
    expect(existsSync(dir as string)).toBe(false);
    expect(repo.git('worktree', 'list').split('\n')).toHaveLength(1);
    expect(repo.git('status', '--porcelain')).toBe('');
  });
});

test('a file the fix added is removed in the scratch worktree', async () => {
  await withTempRepo(async (repo) => {
    branch(repo, { 'src/new.ts': 'new\n', 'test/fix.test.ts': 'test\n' });
    const bun = join(repo.home, 'bun-new.sh');
    const seen = join(repo.home, 'seen-new');
    writeFileSync(
      bun,
      `#!/bin/sh\nif [ "$1" = "install" ]; then exit 0; fi\nls src > ${JSON.stringify(seen)}\necho "(fail) new [1ms]"\nexit 1\n`,
    );
    chmodSync(bun, 0o755);
    expect(run(repo, bun).code).toBe(0);
    expect(readFileSync(seen, 'utf8').trim()).toBe('fix.ts');
  });
});
