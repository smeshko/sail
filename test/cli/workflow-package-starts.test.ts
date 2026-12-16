// The workflow package on the start paths that are not `sail <ticket>` in process (ADW-621): a watched dispatch, a
// seeded run and a pull-request start. Each is `sail` as a process of its own, so the package's virtual module is the
// process's and the repository's temp HOME holds what the run writes.
import { expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK, EXIT_REFUSED } from '../../src/cli/exit-codes';
import type { RunHeader } from '../../src/engine/run-header';
import { write } from '../helpers/fixture';
import { copyPackageRepo } from '../helpers/package-repo';
import { commitBranch, seedPullRequests } from '../helpers/pr-workflow';
import { sail } from '../helpers/sail-process';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const DISPATCHED = 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N';

const runIds = (repoDir: string): string[] =>
  existsSync(join(repoDir, '.sail-runs'))
    ? readdirSync(join(repoDir, '.sail-runs'))
        .filter((name) => name !== 'fake')
        .sort()
    : [];

const header = (repoDir: string, runId: string): RunHeader =>
  JSON.parse(readFileSync(join(repoDir, '.sail-runs', runId, 'run.json'), 'utf8'));

const copyOf = (repoDir: string, runId: string) => join(repoDir, '.sail-runs', runId, 'definition', '.sail-package');

function commitSail(repo: TempRepo): void {
  repo.git('add', '.sail');
  repo.git('commit', '-q', '-m', 'definitions');
}

function breakProject(sail: string, how: 'path' | 'version'): void {
  const project = join(sail, 'project.yaml');
  const text = readFileSync(project, 'utf8');
  writeFileSync(
    project,
    how === 'path'
      ? text.replace('../workflow-package', '../no-such-package')
      : text.replace('version: 1.0.0', 'version: 2.0.0'),
  );
}

test('a dispatched start records the package and holds its copy, resolving the relative path against the clone', async () => {
  await withTempRepo(async (repo) => {
    const { name } = copyPackageRepo(repo.dir);
    commitSail(repo);
    const run = await sail(repo.dir, repo.env, ['FAKE-1', '--workflow', 'packaged', '--dispatch', DISPATCHED]);
    expect({ code: run.code, stderr: run.stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(header(repo.dir, DISPATCHED).workflowPackage).toEqual({ name, version: '1.0.0' });
    expect(existsSync(join(copyOf(repo.dir, DISPATCHED), 'stages', 'hello', 'stage.ts'))).toBe(true);
  });
});

test('a dispatched start refuses a missing path and another version with exit 3 and no run directory', async () => {
  for (const how of ['path', 'version'] as const) {
    await withTempRepo(async (repo) => {
      const { sail: dir } = copyPackageRepo(repo.dir);
      breakProject(dir, how);
      commitSail(repo);
      const run = await sail(repo.dir, repo.env, ['FAKE-1', '--workflow', 'packaged', '--dispatch', DISPATCHED]);
      expect(run.code).toBe(EXIT_REFUSED);
      expect(run.stderr).toContain(how === 'path' ? 'no-such-package' : '2.0.0');
      expect(runIds(repo.dir)).toEqual([]);
    });
  }
});

test('a seeded run records the package and holds its copy, and refuses a missing path and another version', async () => {
  await withTempRepo(async (repo) => {
    const { name, sail: dir } = copyPackageRepo(repo.dir);
    const first = await sail(repo.dir, repo.env, ['FAKE-1', '--workflow', 'packaged']);
    expect(first.code).toBe(EXIT_OK);
    const [sourceId = ''] = runIds(repo.dir);

    breakProject(dir, 'version');
    const refused = await sail(repo.dir, repo.env, ['run', '--from-run', sourceId, '--stage', 'hello']);
    expect(refused.code).toBe(EXIT_REFUSED);
    expect(refused.stderr).toContain('2.0.0');
    expect(runIds(repo.dir)).toEqual([sourceId]);
    breakProject(dir, 'path');
    const missing = await sail(repo.dir, repo.env, ['run', '--from-run', sourceId, '--stage', 'hello']);
    expect(missing.code).toBe(EXIT_REFUSED);
    expect(runIds(repo.dir)).toEqual([sourceId]);

    writeFileSync(
      join(dir, 'project.yaml'),
      readFileSync(join(dir, 'project.yaml'), 'utf8')
        .replace('../no-such-package', '../workflow-package')
        .replace('2.0.0', '1.0.0'),
    );
    const seeded = await sail(repo.dir, repo.env, ['run', '--from-run', sourceId, '--stage', 'hello']);
    expect({ code: seeded.code, stderr: seeded.stderr }).toEqual({ code: expect.any(Number), stderr: '' });
    const [, runId = ''] = runIds(repo.dir);
    expect(header(repo.dir, runId).workflowPackage).toEqual({ name, version: '1.0.0' });
    expect(existsSync(join(copyOf(repo.dir, runId), 'package.json'))).toBe(true);
  });
});

/** Adds `packaged-pr`, a pull-request workflow calling the package's stage, and one designated pull request. */
function withPullRequest(repo: TempRepo, name: string, sail: string): void {
  write(
    sail,
    'workflows/packaged-pr/workflow.ts',
    `import { workflow } from 'sail';
import { pr } from 'sail/intakes';
import { hello } from '${name}/stages/hello/stage.ts';

export default workflow('packaged-pr', { intake: pr, version: 1 }, async (run) => {
  const greeted = await run.stage(hello);
  if (greeted.outcome === 'failed') return run.fail('hello failed');
  return { text: greeted.output.text };
});
`,
  );
  commitBranch(repo, 'sail/FAKE-1-add-a-greeting', 'greet.txt');
  seedPullRequests(sail, repo, [{ number: 1, head: 'sail/FAKE-1-add-a-greeting', ticketKey: 'FAKE-1' }]);
}

test('a pull-request start records the package and holds its copy', async () => {
  await withTempRepo(async (repo) => {
    const { name, sail: dir } = copyPackageRepo(repo.dir);
    withPullRequest(repo, name, dir);
    const run = await sail(repo.dir, repo.env, ['#1', '--workflow', 'packaged-pr']);
    expect({ code: run.code, stderr: run.stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    const [runId = ''] = runIds(repo.dir);
    expect(header(repo.dir, runId).workflowPackage).toEqual({ name, version: '1.0.0' });
    expect(existsSync(join(copyOf(repo.dir, runId), 'stages', 'hello', 'stage.ts'))).toBe(true);
  });
});

test('a pull-request start refuses a missing path and another version with exit 3 and no run directory', async () => {
  for (const how of ['path', 'version'] as const) {
    await withTempRepo(async (repo) => {
      const { name, sail: dir } = copyPackageRepo(repo.dir);
      withPullRequest(repo, name, dir);
      breakProject(dir, how);
      const run = await sail(repo.dir, repo.env, ['#1', '--workflow', 'packaged-pr']);
      expect(run.code).toBe(EXIT_REFUSED);
      expect(run.stderr).toContain('workflowPackage:');
      expect(runIds(repo.dir)).toEqual([]);
    });
  }
});
