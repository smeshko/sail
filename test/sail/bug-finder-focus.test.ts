// The bug finder's focus: `pickFocus` is the same for the same run id and tree, and `focus.mjs` prints it for the
// workspace's tracked files.
import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { withTempRepo } from '../helpers/temp-repo';

const FINDER = join(import.meta.dir, '..', '..', '.sail', 'workflows', 'bug-finder');
const { pickFocus, MAX_FILES } = (await import(join(FINDER, 'focus.mjs'))) as {
  pickFocus: (seed: string, paths: string[]) => { seed: string; directory: string; files: string[] };
  MAX_FILES: number;
};

const tree = [
  ...Array.from({ length: 8 }, (_, i) => `src/engine/file${i}.ts`),
  'src/engine/types.d.ts',
  'src/cli/index.ts',
  'src/cli/exit-codes.ts',
  'src/ports/a.ts',
  '.sail/lib/play.mjs',
  '.sail/lib/play.sh',
  'packages/sail-workflows/lib/builder.ts',
  'packages/sail-workflows/stages/open/prompt.md',
  '.sail/fake/harness.ts',
  '.sail/fake/seed.mjs',
  '.sail/workflows/chore/workflow.ts',
  'README.md',
  'docs/guide.ts',
  'src/notes.md',
  'test/a.test.ts',
];

test('pickFocus gives the same directory and files for the same seed, at most five, all in one directory', () => {
  const first = pickFocus('run-a', tree);
  expect(pickFocus('run-a', [...tree].reverse())).toEqual(first);
  expect(first.files.length).toBeGreaterThan(0);
  expect(first.files.length).toBeLessThanOrEqual(MAX_FILES);
  expect(first.seed).toBe('run-a');
  for (const file of first.files) expect(dirname(file)).toBe(first.directory);
});

test('pickFocus takes only source files under src/, .sail/ and the workflow package, never a .d.ts, a .md or .sail/fake/', () => {
  const seen = new Set<string>();
  for (let n = 0; n < 60; n++) for (const file of pickFocus(`seed-${n}`, tree).files) seen.add(file);
  expect([...seen].sort()).toEqual(
    [
      'src/engine/file0.ts',
      'src/engine/file1.ts',
      'src/engine/file2.ts',
      'src/engine/file3.ts',
      'src/engine/file4.ts',
      'src/engine/file5.ts',
      'src/engine/file6.ts',
      'src/engine/file7.ts',
      'src/cli/index.ts',
      'src/cli/exit-codes.ts',
      'src/ports/a.ts',
      '.sail/lib/play.mjs',
      '.sail/lib/play.sh',
      'packages/sail-workflows/lib/builder.ts',
      '.sail/workflows/chore/workflow.ts',
    ].sort(),
  );
});

test('pickFocus returns no files for a tree with none under the roots', () => {
  expect(pickFocus('run-a', ['README.md', 'docs/a.ts', 'src/a.d.ts', '.sail/fake/x.ts'])).toEqual({
    seed: 'run-a',
    directory: '',
    files: [],
  });
});

test('over 20 seeds on a tree of several directories, pickFocus picks more than one directory', () => {
  const directories = new Set(Array.from({ length: 20 }, (_, n) => pickFocus(`run-${n}`, tree).directory));
  expect(directories.size).toBeGreaterThan(1);
});

test('focus.mjs prints the focus of the workspace tracked files for RUN_ID', async () => {
  await withTempRepo(async (repo) => {
    for (const path of ['src/a/one.ts', 'src/a/two.ts', 'notes.md']) {
      mkdirSync(join(repo.dir, dirname(path)), { recursive: true });
      writeFileSync(join(repo.dir, path), 'x\n');
    }
    repo.git('add', '-A');
    repo.git('commit', '-m', 'files');
    const run = () =>
      Bun.spawnSync([process.execPath, join(FINDER, 'stages', '02-focus', 'focus.mjs')], {
        cwd: repo.dir,
        env: { ...repo.env, WORKSPACE: repo.dir, RUN_ID: 'tick-bug-finder-1' },
      });
    const result = run();
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout.toString().trim())).toEqual({
      seed: 'tick-bug-finder-1',
      directory: 'src/a',
      files: ['src/a/one.ts', 'src/a/two.ts'],
    });
    expect(run().stdout.toString()).toBe(result.stdout.toString());
  });
});
