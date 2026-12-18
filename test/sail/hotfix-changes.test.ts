// review-light's hotfix-changes stage: its run.sh run on real commits, with fake pull request #7's seed pointed at them, so
// the script's git diff runs rather than a seeded report. The rule is `packages/sail-workflows/lib/ship-criteria.mjs`.
import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { OWN_PACKAGE, writeOwnSail } from '../helpers/own-sail';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '../..');

function put(repo: TempRepo, path: string, text: string): void {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
}

/** Commits the base, then what `change` makes over it, points pull request #7 at the two, and runs the stage. */
function stage(repo: TempRepo, change: (repo: TempRepo) => void) {
  writeOwnSail(repo);
  put(repo, 'src/a.ts', 'export const a = 1;\n');
  repo.git('add', 'src/a.ts');
  repo.git('commit', '-qm', 'base');
  const base = repo.git('rev-parse', 'HEAD').trim();
  change(repo);
  const head = repo.git('rev-parse', 'HEAD').trim();
  const seed = join(repo.dir, '.sail/fake/prs.json');
  const world = JSON.parse(readFileSync(seed, 'utf8'));
  Object.assign(world.pullRequests[0], { base: 'staging', baseSha: base, headSha: head });
  writeFileSync(seed, JSON.stringify(world));
  const pr = join(repo.home, 'pr');
  const sha = join(repo.home, 'head');
  writeFileSync(pr, JSON.stringify({ number: 7, url: 'fake://codehost/sail/pull/7' }));
  writeFileSync(sha, head);
  const child = Bun.spawnSync([join(repo.dir, '.sail/workflows/review-light/stages/03-hotfix-changes/run.sh')], {
    cwd: repo.dir,
    env: {
      ...repo.env,
      PATH: `${join(ROOT, 'bin')}:${repo.env.PATH}`,
      SAIL_BUN: process.execPath,
      SAIL_CONFIG: join(repo.dir, '.sail/project.yaml'),
      SAIL_PACKAGE: OWN_PACKAGE,
      // A stage name with no seed in .sail/fake/scripts runs the script, on these commits.
      STAGE: 'hotfix-changes-real',
      INPUT_PR: pr,
      INPUT_HEADSHA: sha,
    },
  });
  if (child.exitCode !== 0 && child.exitCode !== 1) console.error(child.stderr.toString());
  return { code: child.exitCode, output: JSON.parse(child.stdout.toString().trim().split('\n').at(-1) || 'null') };
}

function commit(repo: TempRepo, message: string): void {
  repo.git('add', '-A');
  repo.git('commit', '-qm', message);
}

test('a head changing 2 files and 30 lines outside test/ exits 0', async () => {
  await withTempRepo((repo) => {
    const result = stage(repo, (r) => {
      put(r, 'src/a.ts', Array.from({ length: 19 }, (_, i) => `export const a${i} = 1;\n`).join(''));
      put(r, 'src/b.ts', `${'export const b = 1;\n'.repeat(10)}`);
      put(r, 'test/b.test.ts', 'export {};\n'.repeat(300));
      commit(r, 'fix');
    });
    expect(result.code).toBe(0);
    expect(result.output).toMatchObject({
      ok: true,
      paths: ['src/a.ts', 'src/b.ts', 'test/b.test.ts'],
      files: 2,
      lines: 30,
      missed: [],
    });
  });
}, 60_000);

test('a head changing src/sdk/index.ts exits 1 and names the miss', async () => {
  await withTempRepo((repo) => {
    const result = stage(repo, (r) => {
      put(r, 'src/sdk/index.ts', 'export {};\n');
      commit(r, 'sdk');
    });
    expect(result.code).toBe(1);
    expect(result.output).toEqual({
      ok: false,
      paths: ['src/sdk/index.ts'],
      files: 1,
      lines: 1,
      missed: ['no change to the SDK or its types: src/sdk/index.ts'],
    });
  });
}, 60_000);

test('a head changing four files exits 1 naming the count', async () => {
  await withTempRepo((repo) => {
    const result = stage(repo, (r) => {
      for (const name of ['a', 'b', 'c', 'd']) put(r, `src/x-${name}.ts`, 'export {};\n');
      commit(r, 'four');
    });
    expect(result.code).toBe(1);
    expect(result.output.missed).toEqual(['at most 3 files outside tests: it changes 4']);
  });
}, 60_000);
