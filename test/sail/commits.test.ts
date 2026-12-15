// review's `commits` stage script: writes the commit log of base..HEAD to commits.txt, and refuses a base that isn't a sha.
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withTempRepo } from '../helpers/temp-repo';

const SCRIPT = join(import.meta.dir, '..', '..', '.sail', 'workflows', 'review', 'stages', '01-commits', 'commits.mjs');

/** Runs the script in `cwd` with `base` as `$INPUT_BASE` and a fresh `$STAGE_OUT`. */
function runScript(cwd: string, env: Record<string, string | undefined>, base: string, tmp: string) {
  const out = join(tmp, 'out');
  mkdirSync(out, { recursive: true });
  const input = join(tmp, 'base');
  writeFileSync(input, `${base}\n`);
  const result = Bun.spawnSync([process.execPath, SCRIPT], {
    cwd,
    env: { ...env, INPUT_BASE: input, STAGE_OUT: out },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    file: join(out, 'commits.txt'),
  };
}

test('commits.txt holds every subject and changed file of base..HEAD, and the count is printed', async () => {
  await withTempRepo(async (repo) => {
    const base = repo.git('rev-parse', 'HEAD').trim();
    writeFileSync(join(repo.dir, 'alpha.txt'), 'a\n');
    repo.git('add', 'alpha.txt');
    repo.git('commit', '-m', 'first subject');
    writeFileSync(join(repo.dir, 'beta.txt'), 'b\n');
    repo.git('add', 'beta.txt');
    repo.git('commit', '-m', 'second subject');
    const tmp = join(repo.home, 'commits');
    const run = runScript(repo.dir, repo.env, base, tmp);
    expect(run.code).toBe(0);
    expect(JSON.parse(run.stdout.trim())).toEqual({ commits: 2 });
    const log = readFileSync(run.file, 'utf8');
    expect(log).toContain('first subject');
    expect(log).toContain('second subject');
    expect(log).toContain('alpha.txt');
    expect(log).toContain('beta.txt');
  });
});

test('commits.txt holds a long path whole', async () => {
  await withTempRepo(async (repo) => {
    const base = repo.git('rev-parse', 'HEAD').trim();
    const folder = ['.sail', 'workflows', 'review', 'stages', '07-review-bugs', 'a-folder-with-a-long-name'].join('/');
    const path = `${folder}/${'long-'.repeat(20)}name.md`;
    mkdirSync(join(repo.dir, folder), { recursive: true });
    writeFileSync(join(repo.dir, path), 'a\n');
    repo.git('add', path);
    repo.git('commit', '-m', 'a long path');
    const run = runScript(repo.dir, repo.env, base, join(repo.home, 'commits-long'));
    expect(run.code).toBe(0);
    expect(readFileSync(run.file, 'utf8')).toContain(path);
  });
});

test('a base that is no sha exits non-zero and writes no file', async () => {
  await withTempRepo(async (repo) => {
    const tmp = join(repo.home, 'commits-bad');
    const run = runScript(repo.dir, repo.env, '--output=x', tmp);
    expect(run.code).not.toBe(0);
    expect(existsSync(run.file)).toBe(false);
    expect(existsSync(join(repo.dir, 'x'))).toBe(false);
  });
});
