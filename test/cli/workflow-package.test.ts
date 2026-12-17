// A repository's workflow package (ADW-621), in process through run(): `sail <ticket>` records the package in the run
// header and copies it into the run, and every start refuses a missing path or another version before a run directory
// exists. Each case has a temp repository of its own: the package is a process-global virtual module by name, so each
// copy of the fixture takes a unique package name.
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { EXIT_OK, EXIT_REFUSED } from '../../src/cli/exit-codes';
import type { RunHeader } from '../../src/engine/run-header';
import { validateRunDir } from '../../src/engine/schemas';
import { copyPackageRepo } from '../helpers/package-repo';
import { runCaptured } from '../helpers/run-captured';
import { withTempRepo } from '../helpers/temp-repo';

const runIds = (repoDir: string): string[] =>
  existsSync(join(repoDir, '.sail-runs'))
    ? readdirSync(join(repoDir, '.sail-runs'))
        .filter((name) => name !== 'fake')
        .sort()
    : [];

const readHeader = (repoDir: string, runId: string): RunHeader =>
  JSON.parse(readFileSync(join(repoDir, '.sail-runs', runId, 'run.json'), 'utf8'));

const START = ['FAKE-1', '--workflow', 'packaged'];

test('sail <ticket> records the package in run.json, gives its stage the package: origin and copies the package into the run', async () => {
  await withTempRepo(async (repo) => {
    const { name, packageDir } = copyPackageRepo(repo.dir);
    const { code, stderr } = await runCaptured(START, repo.dir);
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    const [runId = ''] = runIds(repo.dir);
    const header = readHeader(repo.dir, runId);
    expect(header.workflowPackage).toEqual({ name, version: '1.0.0' });
    expect(header.stages.hello?.origin).toBe(`package:${name}/stages/hello`);
    const copy = join(repo.dir, '.sail-runs', runId, 'definition', '.sail-package');
    expect(readFileSync(join(copy, 'package.json'), 'utf8')).toBe(
      readFileSync(join(packageDir, 'package.json'), 'utf8'),
    );
    expect(existsSync(join(copy, 'stages', 'hello', 'stage.ts'))).toBe(true);
    expect(validateRunDir(join(repo.dir, '.sail-runs', runId)).issues).toEqual([]);
  });
});

test("the package stage reads its folder from the run's copy: its output holds message.txt's text", async () => {
  await withTempRepo(async (repo) => {
    copyPackageRepo(repo.dir);
    const { code } = await runCaptured(START, repo.dir);
    expect(code).toBe(EXIT_OK);
    const [runId = ''] = runIds(repo.dir);
    const result = JSON.parse(
      readFileSync(join(repo.dir, '.sail-runs', runId, '02-hello', 'call-1', 'result.json'), 'utf8'),
    );
    expect(result.output).toEqual({ text: 'hello from the package' });
  });
});

/** Breaks the package of the repository `sail` names: another path, or another version. */
function break_(sail: string, how: 'path' | 'version'): void {
  const project = join(sail, 'project.yaml');
  const text = readFileSync(project, 'utf8');
  writeFileSync(
    project,
    how === 'path'
      ? text.replace('../workflow-package', '../no-such-package')
      : text.replace('version: 1.0.0', 'version: 2.0.0'),
  );
}

test('a missing package path refuses the start with exit 3, naming the path, and leaves no run directory', async () => {
  await withTempRepo(async (repo) => {
    const { sail } = copyPackageRepo(repo.dir);
    break_(sail, 'path');
    const { code, stderr } = await runCaptured(START, repo.dir);
    expect(code).toBe(EXIT_REFUSED);
    expect(stderr).toContain(join(dirname(repo.dir), 'no-such-package'));
    expect(runIds(repo.dir)).toEqual([]);
  });
});

test('another package version refuses the start with exit 3, naming both versions and the path, and leaves no run directory', async () => {
  await withTempRepo(async (repo) => {
    const { sail, packageDir } = copyPackageRepo(repo.dir);
    break_(sail, 'version');
    const { code, stderr } = await runCaptured(START, repo.dir);
    expect(code).toBe(EXIT_REFUSED);
    for (const text of ['2.0.0', '1.0.0', packageDir]) expect(stderr).toContain(text);
    expect(runIds(repo.dir)).toEqual([]);
  });
});

test('the dry run refuses a missing path and another version as a start does', async () => {
  for (const how of ['path', 'version'] as const) {
    await withTempRepo(async (repo) => {
      const { sail } = copyPackageRepo(repo.dir);
      break_(sail, how);
      const { code, stderr } = await runCaptured([...START, '--dry-run'], repo.dir);
      expect(code).toBe(EXIT_REFUSED);
      expect(stderr).toContain('workflowPackage:');
      expect(runIds(repo.dir)).toEqual([]);
    });
  }
});

test('the dry run prints the package stage with its package: origin', async () => {
  await withTempRepo(async (repo) => {
    const { name } = copyPackageRepo(repo.dir);
    const { code, stdout } = await runCaptured([...START, '--dry-run'], repo.dir);
    expect(code).toBe(EXIT_OK);
    expect(stdout).toContain(`stage hello  script  package:${name}/stages/hello`);
  });
});

const PACKAGE_STAGE = `import { script, z } from 'sail';
export const greet = script('greet', {
  run: './run.sh',
  output: z.object({ ok: z.boolean() }),
  exitCodes: { passed: [0], failed: [1] },
});
`;

/** Writes a `greet` stage under the package's `workflows/packaged/stages/` and makes the `packaged` workflow call it. */
function addPackagedStage(sail: string, packageDir: string, name: string): void {
  const dir = join(packageDir, 'workflows', 'packaged', 'stages', 'greet');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'stage.ts'), PACKAGE_STAGE);
  writeFileSync(join(dir, 'run.sh'), '#!/bin/sh\necho \'{"ok":true}\'\n', { mode: 0o755 });
  const file = join(sail, 'workflows', 'packaged', 'workflow.ts');
  const text = readFileSync(file, 'utf8')
    .replace(
      "import { local } from './stages/local/stage';",
      `import { local } from './stages/local/stage';\nimport { greet } from '${name}/workflows/packaged/stages/greet/stage.ts';`,
    )
    .replace('  const greeted', '  await run.stage(greet);\n  const greeted');
  writeFileSync(file, text);
}

test("a .sail/ workflow imports the package's folder of the same name: the start runs and the stage's origin is package:", async () => {
  await withTempRepo(async (repo) => {
    const { name, sail, packageDir } = copyPackageRepo(repo.dir);
    addPackagedStage(sail, packageDir, name);
    const { code, stderr } = await runCaptured(START, repo.dir);
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    const [runId = ''] = runIds(repo.dir);
    expect(readHeader(repo.dir, runId).stages.greet?.origin).toBe(`package:${name}/workflows/packaged/stages/greet`);
  });
});

test("another workflow's import of the package's private folder is refused by sail check", async () => {
  await withTempRepo(async (repo) => {
    const { name, sail, packageDir } = copyPackageRepo(repo.dir);
    addPackagedStage(sail, packageDir, name);
    const other = join(sail, 'workflows', 'other');
    mkdirSync(other, { recursive: true });
    writeFileSync(
      join(other, 'workflow.ts'),
      `import { workflow } from 'sail';
import { ticket } from 'sail/intakes';
import { greet } from '${name}/workflows/packaged/stages/greet/stage.ts';

export default workflow('other', { intake: ticket, version: 1 }, async (run) => {
  await run.stage(greet);
  return {};
});
`,
    );
    const { code, stdout, stderr } = await runCaptured(['check'], repo.dir);
    expect(code).not.toBe(EXIT_OK);
    expect(stdout + stderr).toContain('which is private to workflow packaged');
  });
});
