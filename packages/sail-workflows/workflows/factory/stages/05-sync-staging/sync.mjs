// Merges the base branch's remote ref (origin/staging, or the builder's `base` bound as $INPUT_BASEBRANCH), as the
// workspace's fetch left it, into the workspace's branch, so a retry that continues a kept branch carries the commits the
// base gained since. No such ref (a workspace with no remote) and a base the branch already holds are nothing to do. A
// conflicting merge is aborted, its conflicted paths named, so the branch is left as it was. A push never forces, so the branch takes a merge commit, never a rebase. Prints the Synced.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { baseBranch } from '../../../../lib/repository.mjs';

const ticketKey = readFileSync(process.env.INPUT_TICKETKEY, 'utf8').trim();

/** Runs git in the workspace: its exit code and trimmed stdout. */
function git(...args) {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  if (result.stderr) process.stderr.write(result.stderr);
  return { code: result.status, out: (result.stdout ?? '').trim() };
}

const branch = baseBranch();
const base = git('rev-parse', '--verify', '-q', `refs/remotes/origin/${branch}`);
const synced = { moved: false, baseSha: base.code === 0 ? base.out : null, conflicts: [] };
if (synced.baseSha !== null && git('merge-base', '--is-ancestor', synced.baseSha, 'HEAD').code !== 0) {
  synced.moved = true;
  const message = `Merge ${branch} into the kept branch (${ticketKey})`;
  if (git('merge', '--no-ff', '--no-edit', '-m', message, synced.baseSha).code !== 0) {
    synced.conflicts = git('diff', '--name-only', '--diff-filter=U').out.split('\n').filter(Boolean);
    git('merge', '--abort');
    if (synced.conflicts.length === 0) throw new Error(`merging ${synced.baseSha} failed with no conflicted path`);
  }
}
console.log(JSON.stringify(synced));
