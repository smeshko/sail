// sail's own factory sync-staging stage, run as a script: a missing or already-held staging is nothing to do, a moved
// staging is merged in with a merge commit, and a conflicting one is aborted with its paths named. A builder's `base`,
// bound as `baseBranch`, puts its branch in staging's place (ADW-700).
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OWN_PACKAGE, writeOwnSail } from '../helpers/own-sail';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

interface Synced {
  moved: boolean;
  baseSha: string | null;
  conflicts: string[];
}

/** Commits `text` to `file` on the checked-out branch: the new head. */
function commit(repo: TempRepo, file: string, text: string, message: string): string {
  writeFileSync(join(repo.dir, file), text);
  repo.git('add', file);
  repo.git('commit', '-m', message);
  return repo.git('rev-parse', 'HEAD').trim();
}

/**
 * The repository's own `.sail/` with notes.txt, then the branch's own commit to it. With `staging` given, a side commit
 * of it is `refs/remotes/origin/staging`; with `ancestor`, that ref is the commit before the branch's own.
 */
function setUp(
  repo: TempRepo,
  staging?: { file: string; text: string } | 'ancestor',
): { head: string; stagingSha: string | null } {
  writeOwnSail(repo);
  const start = commit(repo, 'notes.txt', 'one\n', 'notes');
  const side = repo.git('branch', '--show-current').trim();
  let stagingSha: string | null = null;
  if (staging === 'ancestor') {
    stagingSha = start;
  } else if (staging !== undefined) {
    repo.git('checkout', '-q', '-b', 'side');
    stagingSha = commit(repo, staging.file, staging.text, 'staging moves');
    repo.git('checkout', '-q', side);
  }
  const head = commit(repo, 'notes.txt', 'one\ntwo from the branch\n', 'the branch');
  if (stagingSha !== null) repo.git('update-ref', 'refs/remotes/origin/staging', stagingSha);
  return { head, stagingSha };
}

/** Runs the stage's run.sh in `repo`, `baseBranch` bound when given: its exit code and its last stdout line parsed. */
function runSync(repo: TempRepo, baseBranch?: string): { code: number; output: Synced } {
  const stageDir = join(OWN_PACKAGE, 'workflows', 'factory', 'stages', '05-sync-staging');
  const out = join(repo.home, 'stage-out');
  mkdirSync(out);
  const ticketKey = join(out, 'ticketKey.txt');
  writeFileSync(ticketKey, 'FAKE-1');
  const base = join(out, 'baseBranch.txt');
  if (baseBranch !== undefined) writeFileSync(base, baseBranch);
  const child = Bun.spawnSync([join(stageDir, 'run.sh')], {
    cwd: repo.dir,
    env: {
      ...repo.env,
      INPUT_TICKETKEY: ticketKey,
      ...(baseBranch === undefined ? {} : { INPUT_BASEBRANCH: base }),
      SAIL_BUN: process.execPath,
      STAGE_OUT: out,
      SAIL_PACKAGE: OWN_PACKAGE,
    },
  });
  const lines = child.stdout.toString().trim().split('\n');
  return { code: child.exitCode ?? -1, output: JSON.parse(lines.at(-1) ?? 'null') };
}

test('no staging ref is nothing to do: moved false, no base, the head unchanged', async () => {
  await withTempRepo(async (repo) => {
    const { head } = setUp(repo);
    const { code, output } = runSync(repo);
    expect(code).toBe(0);
    expect(output).toEqual({ moved: false, baseSha: null, conflicts: [] });
    expect(repo.git('rev-parse', 'HEAD').trim()).toBe(head);
  });
}, 60_000);

test('a staging the branch already holds is nothing to do: no merge, the head unchanged', async () => {
  await withTempRepo(async (repo) => {
    const { head, stagingSha } = setUp(repo, 'ancestor');
    const { code, output } = runSync(repo);
    expect(code).toBe(0);
    expect(output).toEqual({ moved: false, baseSha: stagingSha, conflicts: [] });
    expect(repo.git('rev-parse', 'HEAD').trim()).toBe(head);
  });
}, 60_000);

test('a moved staging that merges cleanly is committed as a merge naming staging and the ticket', async () => {
  await withTempRepo(async (repo) => {
    const { head, stagingSha } = setUp(repo, { file: 'other.txt', text: 'a new file\n' });
    const { code, output } = runSync(repo);
    expect(code).toBe(0);
    expect(output).toEqual({ moved: true, baseSha: stagingSha, conflicts: [] });
    expect(repo.git('log', '-1', '--format=%P%n%s').trim()).toBe(
      `${head} ${stagingSha}\nMerge staging into the kept branch (FAKE-1)`,
    );
    expect(readFileSync(join(repo.dir, 'other.txt'), 'utf8')).toBe('a new file\n');
  });
}, 60_000);

test('a moved staging that conflicts is aborted: head unchanged, no merge in progress, paths named', async () => {
  await withTempRepo(async (repo) => {
    const { head, stagingSha } = setUp(repo, { file: 'notes.txt', text: 'one\ntwo from staging\n' });
    const { code, output } = runSync(repo);
    expect(code).toBe(0);
    expect(output).toEqual({ moved: true, baseSha: stagingSha, conflicts: ['notes.txt'] });
    expect(repo.git('rev-parse', 'HEAD').trim()).toBe(head);
    expect(existsSync(join(repo.dir, '.git', 'MERGE_HEAD'))).toBe(false);
    expect(repo.git('status', '--porcelain').trim()).toBe('');
  });
}, 60_000);

test('with the base bound as main, a moved origin/main is merged, naming main, and origin/staging is not read', async () => {
  await withTempRepo(async (repo) => {
    const { head, stagingSha } = setUp(repo, { file: 'other.txt', text: 'a new file\n' });
    repo.git('update-ref', 'refs/remotes/origin/main', stagingSha ?? '');
    repo.git('update-ref', 'refs/remotes/origin/staging', head);
    const { code, output } = runSync(repo, 'main');
    expect(code).toBe(0);
    expect(output).toEqual({ moved: true, baseSha: stagingSha, conflicts: [] });
    expect(repo.git('log', '-1', '--format=%P%n%s').trim()).toBe(
      `${head} ${stagingSha}\nMerge main into the kept branch (FAKE-1)`,
    );
  });
}, 60_000);
