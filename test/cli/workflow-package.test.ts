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

test("sail check passes a .sail/ workflow importing the package's folder of the same name", async () => {
  await withTempRepo(async (repo) => {
    const { name, sail, packageDir } = copyPackageRepo(repo.dir);
    addPackagedStage(sail, packageDir, name);
    const { code, stdout, stderr } = await runCaptured(['check'], repo.dir);
    expect(stdout + stderr).not.toContain('holds no workflow.ts');
    expect(stdout + stderr).not.toContain('which is private to workflow packaged');
    expect(code).toBe(EXIT_OK);
  });
});

test("sail check reads only the package's workflow folders .sail/workflows/ names: one it lacks is neither missing a workflow.ts nor checked", async () => {
  await withTempRepo(async (repo) => {
    const { name, sail, packageDir } = copyPackageRepo(repo.dir);
    addPackagedStage(sail, packageDir, name);
    // A package workflow this repository doesn't take: no workflow.ts beside its builder, and a stage that won't load.
    const unused = join(packageDir, 'workflows', 'unused', 'stages', 'broken');
    mkdirSync(unused, { recursive: true });
    writeFileSync(join(packageDir, 'workflows', 'unused', 'builder.ts'), 'export const unused = 1;\n');
    writeFileSync(join(unused, 'stage.ts'), "throw new Error('a stage of a workflow nobody takes');\n");
    const { code, stdout, stderr } = await runCaptured(['check'], repo.dir);
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(stdout).not.toContain('unused');
    // Taken, its folder is read: the broken stage is a problem again.
    mkdirSync(join(sail, 'workflows', 'unused'), { recursive: true });
    const taken = await runCaptured(['check'], repo.dir);
    expect(taken.code).not.toBe(EXIT_OK);
    expect(taken.stdout + taken.stderr).toContain('a stage of a workflow nobody takes');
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

test("a script step sees SAIL_PACKAGE as the run's copy of the package, and its result records it relative to the root", async () => {
  await withTempRepo(async (repo) => {
    const { name, sail, packageDir } = copyPackageRepo(repo.dir);
    const dir = join(packageDir, 'stages', 'where');
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'stage.ts'),
      `import { script, z } from 'sail';
export const where = script('where', {
  run: './run.sh',
  output: z.object({ package: z.string(), hasManifest: z.boolean() }),
  exitCodes: { passed: [0], failed: [1] },
});
`,
    );
    writeFileSync(
      join(dir, 'run.sh'),
      `#!/usr/bin/env bash
set -euo pipefail
manifest=false
[ -f "$SAIL_PACKAGE/package.json" ] && manifest=true
printf '{"package":"%s","hasManifest":%s}\\n' "$SAIL_PACKAGE" "$manifest"
`,
      { mode: 0o755 },
    );
    const file = join(sail, 'workflows', 'packaged', 'workflow.ts');
    writeFileSync(
      file,
      readFileSync(file, 'utf8')
        .replace(
          "import { local } from './stages/local/stage';",
          `import { local } from './stages/local/stage';\nimport { where } from '${name}/stages/where/stage.ts';`,
        )
        .replace('  const greeted', '  await run.stage(where);\n  const greeted'),
    );
    const { code, stderr } = await runCaptured(START, repo.dir);
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    const [runId = ''] = runIds(repo.dir);
    const runDir = join(repo.dir, '.sail-runs', runId);
    const result = JSON.parse(readFileSync(join(runDir, '02-where', 'call-1', 'result.json'), 'utf8'));
    expect(result.output).toEqual({ package: join(runDir, 'definition', '.sail-package'), hasManifest: true });
    expect(result.env.SAIL_PACKAGE).toBe(join('.sail-runs', runId, 'definition', '.sail-package'));
  });
});

test('a step of the run that names no package has no SAIL_PACKAGE: the local stage of the fixture sees none', async () => {
  await withTempRepo(async (repo) => {
    const { sail } = copyPackageRepo(repo.dir);
    // The same fixture without its package: the config line goes, and the workflow keeps only its own stage.
    writeFileSync(
      join(sail, 'project.yaml'),
      readFileSync(join(sail, 'project.yaml'), 'utf8').replace(/^workflowPackage:.*\n/m, ''),
    );
    writeFileSync(
      join(sail, 'workflows', 'packaged', 'stages', 'local', 'run.sh'),
      '#!/usr/bin/env bash\nset -euo pipefail\n[ -z "${SAIL_PACKAGE+x}" ]\necho \'{"ok":true}\'\n',
      { mode: 0o755 },
    );
    writeFileSync(
      join(sail, 'workflows', 'packaged', 'workflow.ts'),
      `import { workflow } from 'sail';
import { ticket } from 'sail/intakes';
import { local } from './stages/local/stage';

export default workflow('packaged', { intake: ticket, version: 1 }, async (run) => {
  const first = await run.stage(local);
  if (first.outcome === 'failed') return run.fail('SAIL_PACKAGE was set');
  return { ok: true };
});
`,
    );
    const { code, stderr } = await runCaptured(START, repo.dir);
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
  });
});
