// Resuming a run that started with a workflow package (ADW-621): it runs on the copy in its `definition/.sail-package/`,
// never the path on the machine, and a run whose copy is gone is refused. Each `sail` is a process of its own: a
// resume registers the package from the run's copy, and a process holds one directory per package name.
import { expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK, EXIT_REFUSED, EXIT_SUSPENDED } from '../../src/cli/exit-codes';
import { readStatus } from '../../src/engine/run-dir';
import { copyPackageRepo } from '../helpers/package-repo';
import { sail } from '../helpers/sail-process';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const runIds = (repoDir: string): string[] =>
  readdirSync(join(repoDir, '.sail-runs'))
    .filter((name) => name !== 'fake')
    .sort();

/** A run of `packaged` suspended before `hello`, with the package it started on. */
async function suspended(repo: TempRepo) {
  const copy = copyPackageRepo(repo.dir, { unique: false });
  const started = await sail(repo.dir, repo.env, ['FAKE-1', '--workflow', 'packaged', '--until', 'local']);
  expect(started.code).toBe(EXIT_SUSPENDED);
  const [runId = ''] = runIds(repo.dir);
  const dir = join(repo.dir, '.sail-runs', runId);
  expect(readStatus(dir)).toMatchObject({ status: 'suspended', stopReason: 'until' });
  return { ...copy, runId, dir };
}

const helloText = (dir: string) =>
  JSON.parse(readFileSync(join(dir, '02-hello', 'call-1', 'result.json'), 'utf8')).output.text;

test('a run resumed after the package on disk changed completes on the version it started with', async () => {
  await withTempRepo(async (repo) => {
    const { packageDir, runId, dir } = await suspended(repo);
    const before = readFileSync(join(dir, 'run.json'), 'utf8');
    writeFileSync(join(packageDir, 'package.json'), '{ "name": "sail-fixture-package", "version": "1.1.0" }\n');
    writeFileSync(join(packageDir, 'stages', 'hello', 'message.txt'), 'changed since');
    const resumed = await sail(repo.dir, repo.env, ['resume', runId]);
    expect({ code: resumed.code, stderr: resumed.stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(readStatus(dir)).toEqual({ status: 'completed' });
    expect(readFileSync(join(dir, 'run.json'), 'utf8')).toBe(before);
    expect(JSON.parse(before).workflowPackage).toEqual({ name: 'sail-fixture-package', version: '1.0.0' });
    expect(helloText(dir)).toBe('hello from the package');
  });
});

test("a run resumed after the package's directory is gone from the machine completes", async () => {
  await withTempRepo(async (repo) => {
    const { packageDir, runId, dir } = await suspended(repo);
    rmSync(packageDir, { recursive: true });
    const resumed = await sail(repo.dir, repo.env, ['resume', runId]);
    expect({ code: resumed.code, stderr: resumed.stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(readStatus(dir)).toEqual({ status: 'completed' });
    expect(helloText(dir)).toBe('hello from the package');
  });
});

test('a run whose copy of the package is gone is refused on resume with exit 3, naming the package, and stays suspended', async () => {
  await withTempRepo(async (repo) => {
    const { runId, dir } = await suspended(repo);
    rmSync(join(dir, 'definition', '.sail-package'), { recursive: true });
    const resumed = await sail(repo.dir, repo.env, ['resume', runId]);
    expect(resumed.code).toBe(EXIT_REFUSED);
    expect(resumed.stderr).toContain('sail-fixture-package@1.0.0');
    expect(readStatus(dir)).toMatchObject({ status: 'suspended' });
    expect(existsSync(join(dir, '02-hello'))).toBe(false);
  });
});
