// sail's own chore workflow's prose rule and its prose-only stage: `isProse` on paths, and the stage's run.sh run in a
// repository with an `origin/staging` ref and real commits on top. The rule is `.sail/workflows/chore/prose.mjs`.
import { expect, test } from 'bun:test';
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '..', '..');
const CHORE = join(ROOT, '.sail', 'workflows', 'chore');
const { isProse } = (await import(join(CHORE, 'prose.mjs'))) as { isProse(path: string): boolean };

test('isProse is true for README.md, CONTEXT.md and scripts/NOTES.MD', () => {
  for (const path of ['README.md', 'CONTEXT.md', 'scripts/NOTES.MD']) expect(isProse(path)).toBe(true);
});

test('isProse is false for a prompt, a template, a test fixture, a .github file and a code file', () => {
  for (const path of [
    'src/builtins/submit.md',
    '.sail/workflows/groom/stages/05-decide/prompt.md',
    'test/fixtures/render/a.md',
    '.github/pull_request_template.md',
    'scripts/test.ts',
  ]) {
    expect(isProse(path)).toBe(false);
  }
});

interface ProseOnly {
  ok: boolean;
  paths: string[];
  outside: string[];
}

/** A `.sail/` stub on a real git workspace, so run.sh runs the script rather than playing a fake. */
function stubSail(repo: TempRepo): string {
  const sail = mkdtempSync(join(repo.home, 'sail-'));
  mkdirSync(join(sail, 'lib'));
  cpSync(join(ROOT, '.sail', 'lib', 'play.sh'), join(sail, 'lib', 'play.sh'));
  writeFileSync(join(sail, 'project.yaml'), 'adapters:\n  workspace: { use: git-worktree }\n');
  return sail;
}

/** Commits `files` on top of a repository whose `origin/staging` is its first commit, then runs the stage. */
function runStage(repo: TempRepo, files: Record<string, string>): { code: number; output: ProseOnly } {
  repo.git('update-ref', 'refs/remotes/origin/staging', 'HEAD');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo.dir, path, '..'), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
    repo.git('add', path);
  }
  if (Object.keys(files).length > 0) repo.git('commit', '-q', '-m', 'a change');
  const child = Bun.spawnSync([join(CHORE, 'stages', '02-prose-only', 'run.sh')], {
    cwd: repo.dir,
    env: {
      ...repo.env,
      SAIL_BUN: process.execPath,
      SAIL_CONFIG: join(stubSail(repo), 'project.yaml'),
      STAGE: 'prose-only',
    },
  });
  const lines = child.stdout.toString().trim().split('\n');
  return { code: child.exitCode ?? -1, output: JSON.parse(lines.at(-1) || 'null') };
}

test('the stage exits 0 with nothing outside for a branch that changed README.md alone', async () => {
  await withTempRepo((repo) => {
    const { code, output } = runStage(repo, { 'README.md': 'new\n' });
    expect(code).toBe(0);
    expect(output).toEqual({ ok: true, paths: ['README.md'], outside: [] });
  });
}, 60_000);

test('the stage exits 1 naming src/a.ts for a branch that changed it and README.md', async () => {
  await withTempRepo((repo) => {
    const { code, output } = runStage(repo, { 'README.md': 'new\n', 'src/a.ts': 'export {};\n' });
    expect(code).toBe(1);
    expect(output.ok).toBe(false);
    expect(output.outside).toEqual(['src/a.ts']);
    expect(output.paths).toEqual(['README.md', 'src/a.ts']);
  });
}, 60_000);

test('the stage exits 1 for a branch with no change', async () => {
  await withTempRepo((repo) => {
    const { code, output } = runStage(repo, {});
    expect(code).toBe(1);
    expect(output).toEqual({ ok: false, paths: [], outside: [] });
  });
}, 60_000);
