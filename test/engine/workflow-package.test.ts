import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerSail } from '../../src/engine/definitions';
import {
  copyWorkflowPackage,
  packageFiles,
  registerWorkflowPackage,
  resolveRunPackage,
  resolveWorkflowPackage,
} from '../../src/engine/workflow-package';
import { copyPackageRepo } from '../helpers/package-repo';
import { withTempRepo } from '../helpers/temp-repo';

const FIXTURE = join(import.meta.dir, '..', 'fixtures', 'package', 'workflow-package');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sail-wp-'));
  dirs.push(dir);
  return dir;
}

test('an absolute path resolves to the fixture package', () => {
  expect(resolveWorkflowPackage({ workflowPackage: { path: FIXTURE, version: '1.0.0' } }, '/nowhere')).toEqual({
    package: { name: 'sail-fixture-package', version: '1.0.0', dir: FIXTURE },
  });
});

test('a relative path resolves against the root', () => {
  const result = resolveWorkflowPackage(
    { workflowPackage: { path: '../workflow-package', version: '1.0.0' } },
    join(FIXTURE, '..', 'repo'),
  );
  expect(result).toEqual({ package: { name: 'sail-fixture-package', version: '1.0.0', dir: FIXTURE } });
});

test('a config without the key resolves to no package', () => {
  expect(resolveWorkflowPackage({}, '/nowhere')).toEqual({});
});

test('a missing directory is refused naming the path', () => {
  const missing = join(root(), 'no-such');
  const result = resolveWorkflowPackage({ workflowPackage: { path: missing, version: '1.0.0' } }, '/x');
  expect(result).toEqual({ refused: expect.stringContaining(`workflowPackage: ${missing}`) });
});

test('a path that is a file is refused', () => {
  const file = join(root(), 'file');
  writeFileSync(file, 'x');
  const result = resolveWorkflowPackage({ workflowPackage: { path: file, version: '1.0.0' } }, '/x');
  expect('refused' in result && result.refused).toContain(file);
  expect('refused' in result && result.refused).toContain('not a directory');
});

test('a directory with no package.json is refused', () => {
  const dir = root();
  const result = resolveWorkflowPackage({ workflowPackage: { path: dir, version: '1.0.0' } }, '/x');
  expect('refused' in result && result.refused).toContain('package.json');
  expect('refused' in result && result.refused).toContain(dir);
});

function pkgWith(json: string): string {
  const dir = root();
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), json);
  return dir;
}

test('an unparsable package.json is refused', () => {
  const dir = pkgWith('{ nope');
  const result = resolveWorkflowPackage({ workflowPackage: { path: dir, version: '1.0.0' } }, '/x');
  expect('refused' in result && result.refused).toContain('package.json');
});

test('a package.json without a name or version is refused', () => {
  for (const json of ['{"version":"1.0.0"}', '{"name":"a"}', '{"name":1,"version":"1.0.0"}']) {
    const dir = pkgWith(json);
    const result = resolveWorkflowPackage({ workflowPackage: { path: dir, version: '1.0.0' } }, '/x');
    expect('refused' in result && result.refused).toContain('"name" and a "version"');
  }
});

test('a name that is sail, zod or no npm name is refused', () => {
  for (const name of ['sail', 'zod', 'Bad Name', '']) {
    const dir = pkgWith(JSON.stringify({ name, version: '1.0.0' }));
    const result = resolveWorkflowPackage({ workflowPackage: { path: dir, version: '1.0.0' } }, '/x');
    expect('refused' in result && result.refused).toContain('name');
  }
});

test('another version is refused naming both versions and the path', () => {
  const result = resolveWorkflowPackage({ workflowPackage: { path: FIXTURE, version: '2.0.0' } }, '/x');
  expect(result).toEqual({ refused: expect.stringContaining('2.0.0') });
  const message = (result as { refused: string }).refused;
  expect(message).toContain('1.0.0');
  expect(message).toContain(FIXTURE);
});

test('the copy option reads that directory, not the path', () => {
  const copy = pkgWith('{"name":"copied","version":"1.0.0"}');
  const result = resolveWorkflowPackage({ workflowPackage: { path: '/gone', version: '1.0.0' } }, '/x', { copy });
  expect(result).toEqual({ package: { name: 'copied', version: '1.0.0', dir: realpathSync(copy) } });
});

test('a module imported as <name>/stages/hello/stage.ts is the module imported by its absolute path', async () => {
  await withTempRepo(async (repo) => {
    const { name, packageDir } = copyPackageRepo(repo.dir);
    registerSail();
    registerWorkflowPackage({ name, version: '1.0.0', dir: packageDir });
    const bySpecifier = await import(`${name}/stages/hello/stage.ts`);
    const withoutExtension = await import(`${name}/stages/hello/stage`);
    const byPath = await import(join(packageDir, 'stages', 'hello', 'stage.ts'));
    expect(bySpecifier.hello).toBe(byPath.hello);
    expect(withoutExtension.hello).toBe(byPath.hello);
    expect(bySpecifier.hello.name).toBe('hello');
  });
});

test('registering a package again is a no-op, and a name with another directory is a refusal', async () => {
  await withTempRepo(async (repo) => {
    const { name, packageDir } = copyPackageRepo(repo.dir);
    const pkg = { name, version: '1.0.0', dir: packageDir };
    expect(registerWorkflowPackage(pkg)).toBeUndefined();
    expect(registerWorkflowPackage(pkg)).toBeUndefined();
    expect(registerWorkflowPackage({ ...pkg, dir: join(packageDir, '..') })).toEqual({
      refused: expect.stringContaining(`workflow package '${name}' is already registered from ${packageDir}`),
    });
  });
});

test("resolveRunPackage reads the run's copy, and refuses a missing copy, another version and another name", () => {
  const runDir = root();
  const copy = join(runDir, 'definition', '.sail-package');
  mkdirSync(copy, { recursive: true });
  expect(resolveRunPackage(runDir, 'r1', undefined)).toEqual({});
  expect(resolveRunPackage(runDir, 'r1', { name: 'a', version: '1.0.0' })).toEqual({
    refused: "run r1 has no copy of workflow package a@1.0.0 in definition/: it can't be resumed",
  });
  writeFileSync(join(copy, 'package.json'), '{"name":"a","version":"1.0.0"}');
  expect(resolveRunPackage(runDir, 'r1', { name: 'a', version: '1.0.0' })).toEqual({
    package: { name: 'a', version: '1.0.0', dir: realpathSync(copy) },
  });
  expect(resolveRunPackage(runDir, 'r1', { name: 'a', version: '2.0.0' })).toEqual({
    refused: expect.stringContaining('run r1: workflowPackage:'),
  });
  expect(resolveRunPackage(runDir, 'r1', { name: 'b', version: '1.0.0' })).toEqual({
    refused: 'run r1: its copy of the workflow package is a, not b@1.0.0',
  });
});

test('copyWorkflowPackage copies the package without node_modules and .git', () => {
  const runDir = root();
  const pkg = pkgWith('{"name":"a","version":"1.0.0"}');
  for (const skipped of ['node_modules', '.git']) {
    mkdirSync(join(pkg, skipped));
    writeFileSync(join(pkg, skipped, 'x'), 'x');
  }
  mkdirSync(join(pkg, 'stages'));
  writeFileSync(join(pkg, 'stages', 'y.ts'), 'y');
  copyWorkflowPackage(runDir, { dir: pkg });
  const copied = join(runDir, 'definition', '.sail-package');
  expect([...new Bun.Glob('**/*').scanSync({ cwd: copied, dot: true })].sort()).toEqual([
    'package.json',
    'stages/y.ts',
  ]);
});

test('packageFiles lists the module files sorted and none under node_modules', () => {
  const dir = root();
  mkdirSync(join(dir, 'b'), { recursive: true });
  mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true });
  for (const file of ['z.ts', 'b/a.mjs', 'a.js', 'notes.md', 'run.sh', 'node_modules/x/i.js']) {
    writeFileSync(join(dir, file), 'x');
  }
  expect(packageFiles(dir)).toEqual(['a.js', 'b/a.mjs', 'z.ts']);
});
