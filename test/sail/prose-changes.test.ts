// review-light's prose-changes stage: its run.sh run on real commits, with fake pull request #7's seed pointed at them, so
// the script's git diff runs rather than a seeded report. The rule is `packages/sail-workflows/lib/prose.mjs`.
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

/** Commits `files` over a repository's first commit, points pull request #7 at the two, and runs the stage. */
function stage(repo: TempRepo, change: (repo: TempRepo) => void) {
  writeOwnSail(repo);
  put(repo, 'README.md', 'original\n');
  put(repo, 'src/a.ts', 'export const a = 1;\n');
  repo.git('add', 'README.md', 'src/a.ts');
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
  const child = Bun.spawnSync([join(repo.dir, '.sail/workflows/review-light/stages/01-prose-changes/run.sh')], {
    cwd: repo.dir,
    env: {
      ...repo.env,
      PATH: `${join(ROOT, 'bin')}:${repo.env.PATH}`,
      SAIL_BUN: process.execPath,
      SAIL_CONFIG: join(repo.dir, '.sail/project.yaml'),
      SAIL_PACKAGE: OWN_PACKAGE,
      // The own `.sail/` is on the fake workspace, whose play.sh would play the seeded report for `prose-changes`: a stage
      // name with no seed runs the script, on these commits.
      STAGE: 'prose-changes-real',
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

test('a head changing README.md alone exits 0 with nothing outside', async () => {
  await withTempRepo((repo) => {
    const result = stage(repo, (r) => {
      put(r, 'README.md', 'new\n');
      commit(r, 'prose');
    });
    expect(result).toEqual({ code: 0, output: { ok: true, paths: ['README.md'], outside: [] } });
  });
}, 60_000);

test('a head adding src/a.ts beside README.md exits 1 and names it', async () => {
  await withTempRepo((repo) => {
    const result = stage(repo, (r) => {
      put(r, 'README.md', 'new\n');
      put(r, 'src/b.ts', 'export const b = 2;\n');
      commit(r, 'code');
    });
    expect(result).toEqual({
      code: 1,
      output: { ok: false, paths: ['README.md', 'src/b.ts'], outside: ['src/b.ts'] },
    });
  });
}, 60_000);

test('renaming src/a.ts to a.md names the source, which is not prose', async () => {
  await withTempRepo((repo) => {
    const result = stage(repo, (r) => {
      r.git('mv', 'src/a.ts', 'a.md');
      commit(r, 'rename');
    });
    expect(result).toEqual({ code: 1, output: { ok: false, paths: ['a.md', 'src/a.ts'], outside: ['src/a.ts'] } });
  });
}, 60_000);

test('a Markdown file under .sail/ is outside prose', async () => {
  await withTempRepo((repo) => {
    const result = stage(repo, (r) => {
      put(r, '.sail/workflows/x/prompt.md', 'a prompt\n');
      commit(r, 'prompt');
    });
    expect(result).toEqual({
      code: 1,
      output: { ok: false, paths: ['.sail/workflows/x/prompt.md'], outside: ['.sail/workflows/x/prompt.md'] },
    });
  });
}, 60_000);

test('an empty change exits 0: validation decides what it is worth', async () => {
  await withTempRepo((repo) => {
    const result = stage(repo, () => {});
    expect(result).toEqual({ code: 0, output: { ok: true, paths: [], outside: [] } });
  });
}, 60_000);
