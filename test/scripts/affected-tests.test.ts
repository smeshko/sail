// scripts/affected-tests.ts selects the tests the pre-push gate runs: each change's nearest tests. These cases select
// from a small checkout written into a temp repository: a src module and its importers, a spawned CLI, a helper,
// fixtures, a schema and an asset.
import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  affectedTests,
  allTests,
  changedFiles,
  describe,
  importsOf,
  pathsNamedIn,
  type Selection,
  selectTests,
  testArgs,
} from '../../scripts/affected-tests';
import { withTempRepo } from '../helpers/temp-repo';

const TREE: Record<string, string> = {
  'src/sdk/index.ts': 'export const x = 1;\n',
  'src/engine/a.ts': 'export const a = 1;\n',
  'src/engine/b.ts': "import { a } from './a';\nimport { c } from './c';\nexport const b = a + c;\n",
  'src/engine/c.ts': 'export const c = 1;\n',
  'src/engine/schema.ts': "import doc from '../../schemas/doc.json' with { type: 'json' };\nexport { doc };\n",
  'src/kinds/script.ts':
    "import { join } from 'node:path';\nexport const bin = join(import.meta.dir, '..', '..', 'bin', 'sail');\n",
  'src/builtins/brief.ts': "export const brief = Bun.file(join(import.meta.dir, 'brief.md'));\n",
  'src/builtins/brief.md': '# brief\n',
  'src/cli/main.ts': "import { b } from '../engine/b';\nconsole.log(b);\n",
  'schemas/doc.json': '{}\n',
  // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, not a template
  'bin/sail': '#!/bin/sh\nexec bun "${0%/*}/../src/cli/main.ts" "$@"\n',
  'test/engine/a.test.ts': "import { a } from '../../src/engine/a';\n",
  'test/engine/b.test.ts': "import { b } from '../../src/engine/b';\n",
  'test/engine/dynamic.test.ts': "await import('../../src/engine/a');\n",
  'test/engine/schema.test.ts': "import { doc } from '../../src/engine/schema';\n",
  'test/engine/fixtures-root.test.ts': "const FIXTURES = join(import.meta.dir, '..', 'fixtures');\n",
  'test/kinds/script.test.ts': "import { bin } from '../../src/kinds/script';\n",
  'test/builtins/brief.test.ts': "import { brief } from '../../src/builtins/brief';\n",
  'test/cli/spawn.test.ts': "const MAIN = join(import.meta.dir, '..', '..', 'src', 'cli', 'main.ts');\n",
  'test/bin/sail.test.ts': "const BIN = join(import.meta.dir, '..', '..', 'bin', 'sail');\n",
  'test/sdk/alias.test.ts': "import { x } from 'sail';\n",
  // One-segment names reach data only: a temp `main.ts` or a `sail` binary isn't src/cli/main.ts or bin/sail.
  'test/engine/temp-main.test.ts': "writeFileSync(join(dir, 'main.ts'), '');\nconst bin = join(dir, '..', 'sail');\n",
  'test/helpers/clock.ts': 'export const now = () => 0;\n',
  'test/helpers/other.test.ts': 'export {};\n',
  'test/watch/clocked.test.ts': "import { now } from '../helpers/clock';\n",
  'test/types/case.ts': "import { x } from 'sail';\n",
  'test/types/expect.test.ts': "const cases = new Bun.Glob('*.ts');\n",
  'test/runs.test.ts': "const RUN = join(import.meta.dir, 'fixtures', 'runs', ID);\n",
  'test/fixtures/runs/r1/run.json': '{}\n',
  'test/fixtures/repo/.sail/project.yaml': 'name: fixture\n',
  'test/fixtures/repo/.sail/stage.test.ts': "import { x } from 'sail';\n",
  // sail's own .sail/: two workflows, a private and a shared stage, and libs reached by import, path, bare name or not at all.
  '.sail/project.yaml': 'name: sail\n',
  '.sail/fake/harness.json': '{}\n',
  '.sail/workflows/groom/workflow.ts':
    "import './stages/01-a/stage';\nimport '../../stages/shared/stage';\nimport '../../lib/perm';\n",
  '.sail/workflows/groom/stages/01-a/stage.ts': 'export const a = 1;\n',
  '.sail/workflows/groom/stages/01-a/run.sh': 'echo a\n',
  '.sail/workflows/groom/stages/01-a/a.mjs': "const f = join(libDir, 'named.mjs');\n",
  '.sail/workflows/groom/stages/01-a/prompt.md': '# a\n',
  '.sail/workflows/review/workflow.ts': "import './stages/01-r/stage';\n",
  '.sail/workflows/review/stages/01-r/stage.ts': 'export {};\n',
  '.sail/workflows/review/stages/01-r/run.sh': 'exec "$dir/lib/play.sh"\n',
  '.sail/stages/shared/stage.ts': 'export {};\n',
  '.sail/stages/shared/run.sh': 'echo shared\n',
  '.sail/lib/perm.ts': 'export const p = 1;\n',
  '.sail/lib/named.mjs': 'export {};\n',
  '.sail/lib/play.sh': 'echo play\n',
  '.sail/lib/unused.mjs': 'export {};\n',
  'test/helpers/own-sail.ts': 'export const copy = 1;\n',
  'test/helpers/groom-fixture.ts':
    "import { copy } from './own-sail';\nexport const GROOM_RUN = ['FAKE-2', '--workflow', 'groom'];\n",
  'test/groom-run.test.ts': "import { GROOM_RUN } from './helpers/groom-fixture';\n",
  'test/review-run.test.ts':
    "import { copy } from './helpers/own-sail';\nconst RUN = ['#7', '--workflow', 'review'];\n",
  'test/fixture-groom.test.ts': "const RUN = ['--workflow', 'groom'];\n",
  'test/sail/a.test.ts':
    "import { copy } from '../helpers/own-sail';\nconst RUN_SH = join(dir, '.sail', 'workflows', 'groom', 'stages', '01-a', 'run.sh');\n",
  'test/sail/unused.test.ts': "const LIB = '.sail/lib/unused.mjs';\n",
  // A unit test that names its file from a constant holding the `.sail` directory, and one that names a top-level folder.
  '.sail/lib/routes.mjs': 'export {};\n',
  '.sail/memory/groom.yaml': '[]\n',
  'test/sail/routes.test.ts':
    "const SAIL = join(ROOT, '.sail');\nconst lib = await import(join(SAIL, 'lib', 'routes.mjs'));\nconst memory = join(ROOT, '.sail', 'memory');\n",
  'test/engine/temp.test.ts':
    "const a = join(dir, 'workflows', 'groom');\nconst b = join(dir, '.sail', 'project.yaml');\n",
};

function writeTree(dir: string, files: Record<string, string> = TREE): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

/** The tests selected when `changed` changes in a fresh copy of TREE. */
async function select(...changed: string[]): Promise<Selection> {
  return withTempRepo((repo) => {
    writeTree(repo.dir);
    return selectTests(repo.dir, changed);
  });
}

const some = (...tests: string[]): Selection => ({ kind: 'some', tests: tests.sort() });
/** A selection that leaves `tests` copiers to CI's verify, because `because` changed. */
const toCi = (tests: string[], ci: number, because: string): Selection => ({
  kind: 'some',
  tests: tests.sort(),
  ci: { tests: ci, because },
});

test('importsOf resolves relative, index, JSON, dynamic and aliased imports, and leaves packages out', () => {
  const exists = (path: string) => ['src/engine/a.ts', 'src/engine/index.ts', 'schemas/doc.json'].includes(path);
  const text = [
    "import { a } from './a';",
    "import type { T } from '.';",
    "export * from '../engine/a';",
    "import doc from '../../schemas/doc.json' with { type: 'json' };",
    "const lazy = await import('./a');",
    "import { x } from 'sail';",
    "import { y } from 'sail/intakes';",
    "import { join } from 'node:path';",
    "import { z } from 'zod';",
    "import { gone } from './gone';",
  ].join('\n');
  expect(importsOf('src/engine/b.ts', text, exists)).toEqual([
    'src/engine/a.ts',
    'src/engine/index.ts',
    'src/engine/a.ts',
    'schemas/doc.json',
    'src/engine/a.ts',
    'src/sdk/index.ts',
    'src/sdk/intakes.ts',
    'src/engine/gone',
  ]);
});

test('pathsNamedIn reads a run of literals as one path, and a lone literal only when it holds a slash or a file', () => {
  const text = [
    "const MAIN = join(import.meta.dir, '..', '..', 'src', 'cli', 'main.ts');",
    "const RUN = join(dir, 'fixtures', 'runs', ID);",
    "const repo = join(root, 'repo');",
    "Bun.spawn([process.execPath, 'test']);",
    "readFileSync(join(dir, 'brief.md'));",
    'const glob = `src/**/*.ts`;',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, not a template
    'exec bun "${0%/*}/../src/cli/main.ts"',
    "const hidden = join(home, '.sail');",
    "import { a } from '../engine/a';",
  ].join('\n');
  expect(pathsNamedIn(text)).toEqual([
    ['src', 'cli', 'main.ts'],
    ['fixtures', 'runs'],
    ['brief.md'],
    ['src', 'cli', 'main.ts'],
  ]);
});

test('a changed module selects the tests that import it, not the tests of the modules that import it', async () => {
  // src/engine/b.ts imports a, and test/engine/b.test.ts imports b: one step further out, so it is left to CI.
  expect(await select('src/engine/a.ts')).toEqual(some('test/engine/a.test.ts', 'test/engine/dynamic.test.ts'));
});

test('a module no test reaches directly selects the nearest tests, the fewest steps out', async () => {
  // c is imported by b alone. One step out, b.test.ts imports b; src/cli/main.ts imports b too, and the tests that
  // spawn it are a step further.
  expect(await select('src/engine/c.ts')).toEqual(some('test/engine/b.test.ts'));
  expect(await select('src/cli/main.ts')).toEqual(some('test/cli/spawn.test.ts'));
  // Each change walks on its own: one change's nearest tests don't stop another's walk.
  expect(await select('src/engine/c.ts', 'test/watch/clocked.test.ts')).toEqual(
    some('test/engine/b.test.ts', 'test/watch/clocked.test.ts'),
  );
});

test('a path src names reaches it only when it is data: src/kinds/script.ts naming bin/sail is not a dependency', async () => {
  expect(await select('bin/sail')).toEqual(some('test/bin/sail.test.ts'));
  expect(await select('src/builtins/brief.md')).toEqual(some('test/builtins/brief.test.ts'));
  expect(await select('schemas/doc.json')).toEqual(some('test/engine/schema.test.ts'));
});

test('a changed helper widens to the tests that import it and the tests beside it', async () => {
  expect(await select('test/helpers/clock.ts')).toEqual(
    some('test/helpers/other.test.ts', 'test/watch/clocked.test.ts'),
  );
  expect(await select('test/types/case.ts')).toEqual(some('test/types/expect.test.ts'));
});

test('a changed fixture widens to the tests that name its path, and fixture code selects nothing on its own', async () => {
  expect(await select('test/fixtures/runs/r1/run.json')).toEqual(
    some('test/engine/fixtures-root.test.ts', 'test/runs.test.ts'),
  );
  expect(await select('test/fixtures/repo/.sail/project.yaml')).toEqual(
    some('test/engine/fixtures-root.test.ts', 'test/engine/temp.test.ts'),
  );
});

test('the sail alias reaches the SDK, and a changed test selects itself', async () => {
  expect(await select('src/sdk/index.ts')).toEqual(some('test/sdk/alias.test.ts', 'test/types/expect.test.ts'));
  expect(await select('test/watch/clocked.test.ts', 'test/engine/deleted.test.ts')).toEqual(
    some('test/watch/clocked.test.ts'),
  );
});

test('prose, CI and hook changes select no test', async () => {
  expect(
    await select('CONTEXT.md', 'AGENTS.md', 'docs/adr/0001.md', '.github/workflows/verify.yml', '.githooks/pre-push'),
  ).toEqual(some());
});

test("a file under .sail/workflows/<name>/ selects the tests that run that workflow, not another's", async () => {
  expect(await select('.sail/workflows/groom/workflow.ts')).toEqual(some('test/groom-run.test.ts'));
  expect(await select('.sail/workflows/review/workflow.ts')).toEqual(some('test/review-run.test.ts'));
});

test("a private stage's file also selects the unit test that names its folder", async () => {
  const groom = some('test/groom-run.test.ts', 'test/sail/a.test.ts');
  expect(await select('.sail/workflows/groom/stages/01-a/a.mjs')).toEqual(groom);
  expect(await select('.sail/workflows/groom/stages/01-a/run.sh')).toEqual(groom);
});

test('a shared stage or lib selects the tests of the workflows that reach it, by import, path or bare name', async () => {
  expect(await select('.sail/stages/shared/run.sh')).toEqual(some('test/groom-run.test.ts'));
  expect(await select('.sail/lib/perm.ts')).toEqual(some('test/groom-run.test.ts'));
  expect(await select('.sail/lib/named.mjs')).toEqual(some('test/groom-run.test.ts'));
  expect(await select('.sail/lib/play.sh')).toEqual(some('test/review-run.test.ts'));
});

test('a lib no workflow reaches selects its own unit test alone', async () => {
  expect(await select('.sail/lib/unused.mjs')).toEqual(some('test/sail/unused.test.ts'));
});

test('a unit test under test/sail/ is selected for the file it names from a .sail constant, or by a top-level folder', async () => {
  expect(await select('.sail/lib/routes.mjs')).toEqual(some('test/sail/routes.test.ts'));
  expect(await select('.sail/memory/groom.yaml')).toEqual(
    toCi(['test/sail/routes.test.ts'], 3, '.sail/memory/groom.yaml'),
  );
  expect(await select('.sail/project.yaml')).toEqual(toCi([], 3, '.sail/project.yaml'));
});

test('project.yaml and fake/ select their nearest tests and leave the copiers to CI', async () => {
  expect(await select('.sail/project.yaml')).toEqual(toCi([], 3, '.sail/project.yaml'));
  expect(await select('.sail/fake/harness.json')).toEqual(toCi([], 3, '.sail/fake/harness.json'));
});

test("a config change beside a workflow change keeps the workflow's run tests and counts only the copiers it leaves out", async () => {
  expect(await select('.sail/project.yaml', '.sail/workflows/groom/workflow.ts')).toEqual(
    toCi(['test/groom-run.test.ts'], 2, '.sail/project.yaml'),
  );
  expect(await select('.sail/project.yaml', '.sail/workflows/groom/stages/01-a/run.sh')).toEqual(
    toCi(['test/groom-run.test.ts', 'test/sail/a.test.ts'], 1, '.sail/project.yaml'),
  );
});

test('a .md under .sail/ selects nothing, and no .sail/ path selects every test', async () => {
  expect(await select('.sail/workflows/groom/stages/01-a/prompt.md')).toEqual(some());
  for (const path of ['.sail/project.yaml', '.sail/lib/play.sh', '.sail/new-top-level.json']) {
    expect((await select(path)).kind).toBe('some');
  }
});

test('a deleted .sail/ file is placed by its path', async () => {
  expect(await select('.sail/workflows/groom/gone.ts')).toEqual(some('test/groom-run.test.ts'));
  expect(await select('.sail/stages/shared/gone.sh')).toEqual(some('test/groom-run.test.ts'));
});

test('a deleted lib, shared stage or workflow a workflow or test still names selects their run tests', async () => {
  /** The tests selected when `gone` is deleted from TREE and so changed. */
  const deleted = (...gone: string[]) =>
    withTempRepo((repo) => {
      writeTree(repo.dir, Object.fromEntries(Object.entries(TREE).filter(([path]) => !gone.includes(path))));
      return selectTests(repo.dir, gone);
    });
  expect(await deleted('.sail/lib/perm.ts')).toEqual(some('test/groom-run.test.ts'));
  expect(await deleted('.sail/lib/named.mjs')).toEqual(some('test/groom-run.test.ts'));
  expect(await deleted('.sail/lib/play.sh')).toEqual(some('test/review-run.test.ts'));
  expect(await deleted('.sail/stages/shared/stage.ts', '.sail/stages/shared/run.sh')).toEqual(
    some('test/groom-run.test.ts'),
  );
  expect(
    await deleted(
      '.sail/workflows/review/workflow.ts',
      '.sail/workflows/review/stages/01-r/stage.ts',
      '.sail/workflows/review/stages/01-r/run.sh',
    ),
  ).toEqual(some('test/review-run.test.ts'));
});

test('a .sail/ change beside a src change selects both changes tests', async () => {
  expect(await select('.sail/lib/unused.mjs', 'src/engine/a.ts')).toEqual(
    some('test/sail/unused.test.ts', 'test/engine/a.test.ts', 'test/engine/dynamic.test.ts'),
  );
});

test('a toolchain change, or one no rule places, selects every test', async () => {
  for (const path of ['package.json', 'bun.lock', 'bunfig.toml', 'tsconfig.json', 'scripts/test.ts', 'test/setup.ts']) {
    expect(await select('src/engine/a.ts', path)).toEqual({ kind: 'all', reason: `${path} changed` });
  }
  expect(await select('test/coverage-census.test.ts')).toEqual({
    kind: 'all',
    reason: 'test/coverage-census.test.ts changed',
  });
  expect(await select('Makefile')).toEqual({
    kind: 'all',
    reason: 'Makefile changed, and no rule says which tests it reaches',
  });
});

test('changedFiles lists committed, unstaged, deleted and untracked changes since the merge-base', async () => {
  await withTempRepo((repo) => {
    writeTree(repo.dir, { 'src/a.ts': 'export {};\n', 'src/b.ts': 'export {};\n', 'src/c.ts': 'export {};\n' });
    repo.git('add', '.');
    repo.git('commit', '-m', 'tree');
    repo.git('branch', 'staging');
    repo.git('checkout', '-q', '-b', 'feature');
    writeFileSync(join(repo.dir, 'src/a.ts'), 'export const a = 1;\n');
    repo.git('commit', '-qam', 'a');
    repo.git('checkout', '-q', 'staging');
    writeFileSync(join(repo.dir, 'src/b.ts'), 'export const b = 1;\n');
    repo.git('commit', '-qam', 'b on staging');
    repo.git('checkout', '-q', 'feature');
    writeFileSync(join(repo.dir, 'src/c.ts'), 'export const c = 1;\n');
    repo.git('rm', '-q', 'README.md');
    writeFileSync(join(repo.dir, 'src/d.ts'), 'export {};\n');

    // src/b.ts changed on staging after the merge-base, so it isn't the branch's change.
    expect(changedFiles(repo.dir, 'staging', repo.env)).toEqual(['README.md', 'src/a.ts', 'src/c.ts', 'src/d.ts']);
    expect(changedFiles(repo.dir, 'no-such-branch', repo.env)).toBeUndefined();
  });
});

test('affectedTests selects from the branch, and every test when there is no merge-base', async () => {
  await withTempRepo((repo) => {
    writeTree(repo.dir);
    repo.git('add', '.');
    repo.git('commit', '-m', 'tree');
    repo.git('branch', 'staging');
    writeFileSync(join(repo.dir, 'test/helpers/clock.ts'), 'export const now = () => 1;\n');

    expect(affectedTests(repo.dir, 'staging', repo.env)).toEqual(
      some('test/helpers/other.test.ts', 'test/watch/clocked.test.ts'),
    );
    expect(affectedTests(repo.dir, 'origin/staging', repo.env)).toEqual({
      kind: 'all',
      reason: 'no merge-base with origin/staging',
    });
    expect(allTests(repo.dir)).toEqual(
      Object.keys(TREE)
        .filter((path) => path.endsWith('.test.ts') && !path.startsWith('test/fixtures/'))
        .sort(),
    );
  });
});

const CI = { CI: 'true' };

test('testArgs runs the selection with a generous timeout, every test only under test/ and on CI, nothing when empty', () => {
  expect(testArgs({ kind: 'all', reason: 'x' }, CI)).toEqual(['--timeout', '60000', './test']);
  expect(testArgs({ kind: 'all', reason: 'x' }, {})).toBeUndefined();
  expect(testArgs(some('test/a.test.ts', 'test/b.test.ts'), {})).toEqual([
    '--timeout',
    '60000',
    './test/a.test.ts',
    './test/b.test.ts',
  ]);
  expect(testArgs(some(), CI)).toBeUndefined();
});

test('describe says why every test runs or is left to CI, how many were selected, or that the step is skipped', () => {
  expect(describe({ kind: 'all', reason: 'bun.lock changed' }, CI)).toBe(
    'affected tests: every test, because bun.lock changed',
  );
  expect(describe({ kind: 'all', reason: 'bun.lock changed' }, {})).toBe(
    "affected tests: every test, because bun.lock changed. CI's verify runs them, so the test step is skipped here " +
      '(SAIL_FULL_SUITE=1 runs them)',
  );
  expect(describe(some('test/a.test.ts'), {})).toBe('affected tests: 1 file');
  expect(describe(some('test/a.test.ts', 'test/b.test.ts'), {})).toBe('affected tests: 2 files');
  expect(describe(some(), {})).toBe('affected tests: none, so the test step is skipped');
  expect(describe(toCi(['test/a.test.ts'], 40, '.sail/project.yaml'), {})).toBe(
    "affected tests: 1 file. The 40 tests that copy .sail/ are left to CI's verify, because .sail/project.yaml changed",
  );
  expect(describe(toCi([], 1, '.sail/project.yaml'), {})).toBe(
    "affected tests: none, so the test step is skipped. The 1 test that copies .sail/ is left to CI's verify, because .sail/project.yaml changed",
  );
});

test("--list prints the narrow selection on stdout and names the copiers left to CI's verify on stderr", async () => {
  await withTempRepo((repo) => {
    writeTree(repo.dir);
    for (const script of ['scripts/affected-tests.ts', 'scripts/full-suite.ts']) {
      mkdirSync(dirname(join(repo.dir, script)), { recursive: true });
      writeFileSync(join(repo.dir, script), readFileSync(join(import.meta.dir, '..', '..', script)));
    }
    repo.git('add', '-A');
    repo.git('commit', '-m', 'base');
    const base = repo.git('rev-parse', 'HEAD');
    writeFileSync(join(repo.dir, '.sail/project.yaml'), 'name: changed\n');
    repo.git('add', '-A');
    repo.git('commit', '-m', 'config');
    const run = Bun.spawnSync(
      [process.execPath, join(repo.dir, 'scripts/affected-tests.ts'), '--list', '--base', base],
      { cwd: repo.dir, env: repo.env },
    );
    expect(run.exitCode).toBe(0);
    expect(run.stderr.toString().trim()).toBe(
      "affected tests: none, so the test step is skipped. The 3 tests that copy .sail/ are left to CI's verify, because .sail/project.yaml changed",
    );
    expect(run.stdout.toString()).toBe('');
  });
});

// The same selection on this checkout, compared against globs so a new test file needs no edit here.
const CHECKOUT = join(import.meta.dir, '..', '..');
const glob = (pattern: string) => [...new Bun.Glob(pattern).scanSync({ cwd: CHECKOUT })].sort();
const selection = (...changed: string[]) => {
  const found = selectTests(CHECKOUT, changed);
  if (found.kind !== 'some') throw new Error(`expected some tests: ${found.reason}`);
  return found;
};
const selected = (...changed: string[]): readonly string[] => selection(...changed).tests;
const GROOM_RUNS = glob('test/groom-*-run.test.ts');
const REVIEW_RUNS = glob('test/sail-review-*-run.test.ts');

test("on this checkout groom's workflow selects the groom run tests, and no other workflow's", () => {
  const tests = selected('.sail/workflows/groom/workflow.ts');
  expect(GROOM_RUNS.length).toBeGreaterThan(0);
  expect(tests).toEqual(expect.arrayContaining(GROOM_RUNS));
  expect(tests.filter((path) => REVIEW_RUNS.includes(path))).toEqual([]);
  expect(tests).not.toContain('test/chore-run.test.ts');
  expect(tests).not.toContain('test/file-follow-ups-run.test.ts');
});

test('on this checkout the shared merge stage selects the review run tests and its unit test, no groom run test', () => {
  const tests = selected('packages/sail-workflows/stages/merge/merge.mjs');
  expect(REVIEW_RUNS.length).toBeGreaterThan(0);
  expect(tests).toEqual(expect.arrayContaining([...REVIEW_RUNS, 'test/sail/merge.test.ts']));
  expect(tests.filter((path) => GROOM_RUNS.includes(path))).toEqual([]);
});

test("on this checkout a package workflow's builder and private stage select its run tests, as its .sail/ file does", () => {
  for (const path of [
    'packages/sail-workflows/workflows/groom/builder.ts',
    'packages/sail-workflows/workflows/groom/stages/08-act/act.mjs',
  ]) {
    const tests = selected(path);
    expect(tests).toEqual(expect.arrayContaining(GROOM_RUNS));
    expect(tests.filter((each) => REVIEW_RUNS.includes(each))).toEqual([]);
  }
  expect(selected('packages/sail-workflows/workflows/groom/stages/08-act/act.mjs')).toContain('test/sail/act.test.ts');
});

test("on this checkout factory's and chore's workflows select their own run tests", () => {
  const factory = selected('.sail/workflows/factory/workflow.ts');
  expect(factory).toEqual(expect.arrayContaining(['test/factory-run.test.ts', 'test/file-follow-ups-run.test.ts']));
  expect(factory).not.toContain('test/chore-run.test.ts');
  expect(factory.filter((path) => [...GROOM_RUNS, ...REVIEW_RUNS].includes(path))).toEqual([]);
  const chore = selected('.sail/workflows/chore/workflow.ts');
  expect(chore).toContain('test/chore-run.test.ts');
  expect(chore.filter((path) => [...GROOM_RUNS, ...REVIEW_RUNS].includes(path))).toEqual([]);
});

test("on this checkout any .sail/ code selects the test that runs sail check on it, and a prompt doesn't", () => {
  const own = 'test/sail/own-check.test.ts';
  for (const path of [
    '.sail/workflows/bug-finder/stages/01-open-tickets/stage.ts',
    '.sail/workflows/review/workflow.ts',
    'packages/sail-workflows/stages/merge/merge.mjs',
    'packages/sail-workflows/lib/duplicates.mjs',
    'packages/sail-workflows/workflows/groom/builder.ts',
    '.sail/project.yaml',
  ])
    expect({ path, tests: selected(path) }).toEqual({ path, tests: expect.arrayContaining([own]) });
  expect(selected('src/engine/port-calls.ts')).not.toContain(own);
});

test('on this checkout a prompt selects nothing', () => {
  expect(selected('packages/sail-workflows/workflows/review/stages/06-review-architecture/prompt.md')).toEqual([]);
});

test('on this checkout a lib or shared stage selects the run tests of each workflow that reaches it', () => {
  expect(selected('packages/sail-workflows/lib/rulings.mjs')).toEqual(
    expect.arrayContaining([...GROOM_RUNS, 'test/sail/rulings.test.ts']),
  );
  expect(selected('packages/sail-workflows/lib/overlap.mjs')).toEqual(expect.arrayContaining(GROOM_RUNS));
  const play = selected('packages/sail-workflows/lib/play.sh');
  expect(play).toEqual(expect.arrayContaining(['test/chore-run.test.ts', 'test/factory-run.test.ts', ...REVIEW_RUNS]));
  expect(selected('packages/sail-workflows/stages/open/run.sh')).toEqual(
    expect.arrayContaining(['test/factory-run.test.ts', 'test/chore-run.test.ts', 'test/sail/open.test.ts']),
  );
});

test('on this checkout every unit test under test/sail/ is selected by a .sail/ or package file it reads', () => {
  expect(selected('packages/sail-workflows/lib/ticket-routes.mjs')).toContain('test/sail/ticket-routes.test.ts');
  expect(selected('.sail/memory/groom.yaml')).toContain('test/sail/memory.test.ts');
  const paths = [
    ...glob('.sail/{workflows,stages,lib}/**/*'),
    ...glob('packages/sail-workflows/{workflows,stages,lib}/**/*'),
  ].filter((path) => !path.endsWith('.md'));
  const reached = new Set([...selected(...paths), ...selected('.sail/memory/groom.yaml')]);
  expect(glob('test/sail/*.test.ts').filter((path) => !reached.has(path))).toEqual([]);
});

test('on this checkout project.yaml selects the sail check test and leaves the run tests to CI', () => {
  const found = selection('.sail/project.yaml');
  expect(found.tests).toContain('test/sail/own-check.test.ts');
  const wide = [...GROOM_RUNS, ...REVIEW_RUNS, 'test/chore-run.test.ts', 'test/factory-run.test.ts'];
  expect(found.tests.filter((path) => wide.includes(path))).toEqual([]);
  expect(found.ci?.tests).toBeGreaterThan(0);
  expect(found.ci?.because).toBe('.sail/project.yaml');
});

test('on this checkout every run test names a workflow and every lib is reached by one', () => {
  const copiers = glob('test/*-run.test.ts').filter((path) =>
    /helpers\/(?:own-sail|own-review|groom-fixture)'/.test(readFileSync(join(CHECKOUT, path), 'utf8')),
  );
  expect(copiers.length).toBeGreaterThan(0);
  const workflows = glob('.sail/workflows/*/workflow.ts').map((path) => path.split('/')[2] as string);
  const selections = new Map(workflows.map((name) => [name, selected(`.sail/workflows/${name}/workflow.ts`)]));
  const runs = new Set([...selections.values()].flat());
  expect(copiers.filter((path) => !runs.has(path))).toEqual([]);
  const untested = workflows.filter((name) => !selections.get(name)?.some((path) => copiers.includes(path)));
  expect(untested).toEqual([]);
  expect(selections.get('review-light')).toContain('test/sail-review-light-run.test.ts');
  const libs = [...glob('.sail/lib/**/*'), ...glob('packages/sail-workflows/lib/**/*')].filter(
    (path) => !path.endsWith('.md') && !['.sail/lib/demo.mjs', '.sail/lib/demo.sh'].includes(path),
  );
  expect(libs.length).toBeGreaterThan(0);
  const unreached = libs.filter((lib) => !selected(lib).some((path) => copiers.includes(path)));
  expect(unreached).toEqual([]);
});
