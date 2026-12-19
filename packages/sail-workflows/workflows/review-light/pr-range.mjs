// The base a pull request's head is diffed against: the base branch's tip on the remote after a fetch, or the code host's
// recorded base sha where the workspace has no remote. Shared by review-light's prose-changes and hotfix-changes scripts.
import { spawnSync } from 'node:child_process';

function git(...args) {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  if (result.stderr) process.stderr.write(result.stderr);
  return { code: result.status, out: result.stdout ?? '' };
}

/** Runs the git `args` and returns what it printed, or throws with `failure` when it fails. */
export function gitOut(args, failure) {
  const result = git(...args);
  if (result.code !== 0) throw new Error(failure);
  return result.out;
}

/** The sha `<base>...head` is diffed from, for the pull request numbered `number`. */
export function resolveBase(number) {
  const got = spawnSync('sail', ['port', 'codehost', 'get-pull-request', String(number)], { encoding: 'utf8' });
  if (got.status !== 0) throw new Error(`get-pull-request: ${got.stderr.trim()}`);
  const details = JSON.parse(got.stdout.trim().split('\n').at(-1));
  let base = details.baseSha;
  if (git('remote', 'get-url', 'origin').code === 0) {
    if (git('fetch', 'origin', `refs/heads/${details.base}`).code !== 0)
      throw new Error(`fetching ${details.base} failed`);
    const fetched = git('rev-parse', 'FETCH_HEAD');
    if (fetched.code !== 0) throw new Error('resolving FETCH_HEAD failed');
    base = fetched.out.trim();
  }
  return base;
}
