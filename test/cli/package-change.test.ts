import { expect, test } from 'bun:test';
import { appendFileSync, cpSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { workflowPackageChange, workflowPackageState } from '../../src/cli/package-change';
import { copyPackageRepo } from '../helpers/package-repo';
import { withTempRepo } from '../helpers/temp-repo';

function setup(repoDir: string) {
  const world = copyPackageRepo(repoDir);
  const state = () => workflowPackageState(world.sail);
  const stage = join(world.packageDir, 'stages', 'hello', 'stage.ts');
  return { ...world, state, stage, config: join(world.sail, 'project.yaml') };
}

test('an untouched package has one state, and a changed module file another named as its files changing', async () => {
  await withTempRepo(async (repo) => {
    const w = setup(repo.dir);
    const before = w.state();
    expect(before).toBeString();
    expect(w.state()).toBe(before as string);
    appendFileSync(w.stage, '\n// edited\n');
    const after = w.state();
    expect(after).not.toBe(before);
    expect(workflowPackageChange(before as string, after as string)).toEqual({
      name: w.name,
      what: 'its files changed',
    });
  });
});

test('a version moved in package.json and the config reads as a version change', async () => {
  await withTempRepo(async (repo) => {
    const w = setup(repo.dir);
    const before = w.state() as string;
    const json = join(w.packageDir, 'package.json');
    writeFileSync(json, readFileSync(json, 'utf8').replace('1.0.0', '1.1.0'));
    writeFileSync(w.config, readFileSync(w.config, 'utf8').replace('version: 1.0.0', 'version: 1.1.0'));
    expect(workflowPackageChange(before, w.state() as string)).toEqual({
      name: w.name,
      what: 'version 1.0.0 → 1.1.0',
    });
  });
});

test('a config naming another directory reads as a path change with the real paths', async () => {
  await withTempRepo(async (repo) => {
    const w = setup(repo.dir);
    const before = w.state() as string;
    const other = join(dirname(repo.dir), 'other-package');
    cpSync(w.packageDir, other, { recursive: true });
    writeFileSync(w.config, readFileSync(w.config, 'utf8').replace('../workflow-package', '../other-package'));
    expect(workflowPackageChange(before, w.state() as string)).toEqual({
      name: w.name,
      what: `path ${realpathSync(w.packageDir)} → ${realpathSync(other)}`,
    });
  });
});

test('prose, shell and node_modules files do not change the state', async () => {
  await withTempRepo(async (repo) => {
    const w = setup(repo.dir);
    const before = w.state();
    const hello = join(w.packageDir, 'stages', 'hello');
    appendFileSync(join(hello, 'message.txt'), 'more\n');
    appendFileSync(join(hello, 'run.sh'), '# edited\n');
    mkdirSync(join(w.packageDir, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(w.packageDir, 'node_modules', 'dep', 'index.js'), 'export {}\n');
    expect(w.state()).toBe(before as string);
  });
});

test('a state that can not be read is undefined', async () => {
  await withTempRepo(async (repo) => {
    const w = setup(repo.dir);
    const yaml = readFileSync(w.config, 'utf8');

    writeFileSync(w.config, yaml.replace('version: 1.0.0', 'version: 2.0.0'));
    expect(w.state()).toBeUndefined();

    writeFileSync(w.config, yaml.replace('../workflow-package', '../no-such-dir'));
    expect(w.state()).toBeUndefined();

    writeFileSync(w.config, yaml.replace(/^workflowPackage:.*$/m, ''));
    expect(w.state()).toBeUndefined();

    writeFileSync(w.config, 'name: [unclosed\n');
    expect(w.state()).toBeUndefined();
  });
});

test('no change is reported for equal states, two package names or a string that is not JSON', () => {
  const state = (name: string, hash = 'a') => JSON.stringify({ name, version: '1.0.0', dir: '/p', hash });
  expect(workflowPackageChange(state('one'), state('one'))).toBeUndefined();
  expect(workflowPackageChange(state('one'), state('two', 'b'))).toBeUndefined();
  expect(workflowPackageChange(state('one'), 'not json')).toBeUndefined();
  expect(workflowPackageChange('not json', state('one'))).toBeUndefined();
});
