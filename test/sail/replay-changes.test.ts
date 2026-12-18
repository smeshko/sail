// The review's replay-changes stage names the changed review prompts and settings files, on the run's own `.sail/`.
import { expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { writeOwnSail } from '../helpers/own-sail';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '../..');
const gate = (await import(join(ROOT, '.sail/lib/gate-files.mjs'))) as { isGateFile(path: string): boolean };

function setup(repo: TempRepo): string {
  writeOwnSail(repo, { workflowPackage: true });
  writeFileSync(join(repo.dir, 'notes.txt'), 'original\n');
  repo.git('add', 'notes.txt');
  repo.git('commit', '-qm', 'notes');
  return repo.git('rev-parse', 'HEAD').trim();
}
function change(repo: TempRepo, path: string): void {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  appendFileSync(join(repo.dir, path), '\nchanged\n');
}
function commit(repo: TempRepo, ...paths: string[]): void {
  repo.git('add', ...paths);
  repo.git('commit', '-qm', 'change');
}
function stage(repo: TempRepo, base: string) {
  const file = join(repo.home, 'base');
  writeFileSync(file, base);
  const child = Bun.spawnSync([join(repo.dir, 'packages/sail-workflows/stages/replay-changes/run.sh')], {
    cwd: repo.dir,
    env: {
      ...repo.env,
      SAIL_BUN: process.execPath,
      SAIL_CONFIG: join(repo.dir, '.sail/project.yaml'),
      SAIL_PACKAGE: join(repo.dir, 'packages/sail-workflows'),
      INPUT_BASE: file,
    },
  });
  return { code: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
}

test('a head appending to a review prompt and changing notes names only the prompt', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    change(repo, 'packages/sail-workflows/stages/review-bugs/prompt.md');
    change(repo, 'notes.txt');
    commit(repo, 'packages/sail-workflows/stages/review-bugs/prompt.md', 'notes.txt');
    const out = stage(repo, base);
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({ paths: ['packages/sail-workflows/stages/review-bugs/prompt.md'] });
  });
});

test('a head changing the review settings file names it', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    const path = '.sail/workflows/review/settings.json';
    writeFileSync(join(repo.dir, path), '{}\n');
    commit(repo, path);
    expect(JSON.parse(stage(repo, base).stdout)).toEqual({ paths: [path] });
  });
});

test('a head changing only notes and another workflow settings names nothing', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    change(repo, 'notes.txt');
    writeFileSync(join(repo.dir, '.sail/workflows/groom/settings.json'), '{}\n');
    commit(repo, 'notes.txt', '.sail/workflows/groom/settings.json');
    const out = stage(repo, base);
    expect(out.code).toBe(0);
    expect(JSON.parse(out.stdout)).toEqual({ paths: [] });
  });
});

test('a head deleting a review prompt names its path', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    rmSync(join(repo.dir, 'packages/sail-workflows/stages/judge/prompt.md'));
    repo.git('add', '-u');
    repo.git('commit', '-qm', 'delete');
    expect(JSON.parse(stage(repo, base).stdout)).toEqual({ paths: ['packages/sail-workflows/stages/judge/prompt.md'] });
  });
});

test('a base that does not resolve exits 1 and prints no output line', async () => {
  await withTempRepo((repo) => {
    setup(repo);
    const out = stage(repo, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef');
    expect(out.code).toBe(1);
    expect(out.stdout).toBe('');
    expect(out.stderr).toContain('diffing');
  });
});

test('the stage folder is a gate file', () => {
  expect(gate.isGateFile('packages/sail-workflows/stages/replay-changes/changes.mjs')).toBe(true);
  expect(gate.isGateFile('packages/sail-workflows/stages/replay-changes/stage.ts')).toBe(true);
});
