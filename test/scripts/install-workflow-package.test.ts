import { expect, test } from 'bun:test';
import { cpSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { installWorkflowPackage, main, packageSnapshot } from '../../scripts/install-workflow-package';
import { withTempRepo } from '../helpers/temp-repo';

const SOURCE = join(import.meta.dir, '..', '..', 'packages', 'sail-workflows');
const SCRIPT = join(import.meta.dir, '..', '..', 'scripts', 'install-workflow-package.ts');

/** A copy of the real package in `dir`, with a nested file so the walk is shown to go down. */
function copyPackage(dir: string): string {
  const source = join(dir, 'source');
  cpSync(SOURCE, source, { recursive: true });
  mkdirSync(join(source, 'node_modules', 'x'), { recursive: true });
  writeFileSync(join(source, 'node_modules', 'x', 'index.js'), 'skipped\n');
  return source;
}

test('a first install writes every file of the package, byte for byte, under packages/sail-workflows@1.2.0, less node_modules', async () => {
  await withTempRepo((repo) => {
    const source = copyPackage(repo.dir);
    const machine = join(repo.dir, 'machine');
    const target = join(machine, 'packages', 'sail-workflows@1.2.0');
    expect(installWorkflowPackage(source, machine)).toEqual({ installed: target });
    const files = packageSnapshot(target);
    expect(files).toEqual(packageSnapshot(source));
    expect(files).toContain('package.json');
    expect(files).toContain('lib/builder.ts');
    expect(files.some((path) => path.startsWith('node_modules'))).toBe(false);
    for (const path of files) expect(readFileSync(join(target, path))).toEqual(readFileSync(join(source, path)));
  });
});

test('an identical re-install succeeds with exit 0 and writes nothing: the files keep their modification times', async () => {
  await withTempRepo((repo) => {
    const source = copyPackage(repo.dir);
    const machine = join(repo.dir, 'machine');
    const target = join(machine, 'packages', 'sail-workflows@1.2.0');
    installWorkflowPackage(source, machine);
    const before = statSync(join(target, 'package.json')).mtimeMs;
    expect(installWorkflowPackage(source, machine)).toEqual({ unchanged: target });
    expect(main({ SAIL_HOME: machine }, source)).toBe(0);
    expect(statSync(join(target, 'package.json')).mtimeMs).toBe(before);
  });
});

test('a changed byte in the same version is refused with exit 1, naming the target and the path, and leaves the snapshot as it was', async () => {
  await withTempRepo((repo) => {
    const source = copyPackage(repo.dir);
    const machine = join(repo.dir, 'machine');
    const target = join(machine, 'packages', 'sail-workflows@1.2.0');
    installWorkflowPackage(source, machine);
    const installed = readFileSync(join(target, 'lib', 'builder.ts'), 'utf8');
    writeFileSync(join(source, 'lib', 'builder.ts'), `${installed}// changed\n`);
    const result = installWorkflowPackage(source, machine);
    expect(result).toEqual({
      refused: `${target} holds another snapshot of 1.2.0: lib/builder.ts differs; raise the version`,
    });
    expect(main({ SAIL_HOME: machine }, source)).toBe(1);
    expect(readFileSync(join(target, 'lib', 'builder.ts'), 'utf8')).toBe(installed);
  });
});

test('a file added to the package is a difference too', async () => {
  await withTempRepo((repo) => {
    const source = copyPackage(repo.dir);
    const machine = join(repo.dir, 'machine');
    installWorkflowPackage(source, machine);
    writeFileSync(join(source, 'lib', 'extra.ts'), 'export {};\n');
    expect(installWorkflowPackage(source, machine)).toMatchObject({ refused: expect.stringContaining('lib/extra.ts') });
  });
});

test('the spawned script installs the real package under $SAIL_HOME/packages/sail-workflows@1.2.0/', async () => {
  await withTempRepo((repo) => {
    const machine = join(repo.dir, 'machine');
    const spawned = Bun.spawnSync(['bun', SCRIPT], { cwd: repo.dir, env: { ...repo.env, SAIL_HOME: machine } });
    expect({ code: spawned.exitCode, stderr: spawned.stderr.toString() }).toEqual({ code: 0, stderr: '' });
    const target = join(machine, 'packages', 'sail-workflows@1.2.0');
    expect(JSON.parse(readFileSync(join(target, 'package.json'), 'utf8'))).toMatchObject({
      name: 'sail-workflows',
      version: '1.2.0',
    });
    expect(spawned.stdout.toString()).toContain(`installed ${target}`);
  });
});
