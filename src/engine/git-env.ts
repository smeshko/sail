// The environment variables that tie git to one repository: what `git rev-parse --local-env-vars` lists, but the
// user's own `-c` config (`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`), which git keeps when it enters another
// repository too. git exports them to its hooks, so a sail started from a hook would point every git it starts at the
// clone, its index and HEAD included, whatever directory that git runs in. The Workspace adapters' git, the fake code
// host's git and every script step outside the clone go without them. A stage run in isolation keeps them, since it
// runs in the clone.
//
// It also builds the git ceiling a step's git starts under, so it stops at the run directory.

import { realpathSync } from 'node:fs';
import { gitAsync } from '../adapters/workspace/git';

const REPOSITORY_VARIABLES: ReadonlySet<string> = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_OBJECT_DIRECTORY',
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_GRAFT_FILE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_REPLACE_REF_BASE',
  'GIT_PREFIX',
  'GIT_SHALLOW_FILE',
  'GIT_COMMON_DIR',
]);

/** The set variables that tie git to one repository: a script step in the clone keeps them. */
export function repositoryVariables(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && REPOSITORY_VARIABLES.has(entry[0]),
    ),
  );
}

/** `env` without the variables that tie git to one repository, and without the unset ones. */
export function withoutRepositoryVariables(env: Readonly<Record<string, string | undefined>>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined && !REPOSITORY_VARIABLES.has(entry[0]),
    ),
  );
}

/** The variable git reads as a list of directories it never walks up into. */
export const GIT_CEILING = 'GIT_CEILING_DIRECTORIES';

/**
 * The value of `GIT_CEILING_DIRECTORIES` for a step: the run directory first, resolved so git compares the same
 * physical path (an empty entry in the caller's list would otherwise stop git resolving the entries after it), then the
 * caller's own value. Git started in a call's folders stops there instead of reaching the clone; the workspace and a
 * repository made below the run directory are unaffected.
 */
export function gitCeiling(runDir: string, env: Readonly<Record<string, string | undefined>>): string {
  let resolved = runDir;
  try {
    resolved = realpathSync(runDir);
  } catch {
    // A run directory that can't be resolved is used as given.
  }
  const own = env[GIT_CEILING];
  return own === undefined || own === '' ? resolved : `${resolved}:${own}`;
}

/** The clone's local git identity: each value is left out when unset. */
export interface GitIdentity {
  name?: string;
  email?: string;
}

/**
 * The clone's local `user.name` and `user.email`, read in `cwd` (in a worktree, `--local` is the clone's shared
 * `.git/config`), without blocking this process, so parallel calls overlap. `undefined` when `cwd` is no repository, so nothing can be compared.
 */
export async function cloneIdentity(
  cwd: string,
  env: Readonly<Record<string, string | undefined>>,
): Promise<GitIdentity | undefined> {
  const read = await gitAsync(
    cwd,
    ['config', '--local', '--get-regexp', '^user\\.(name|email)$'],
    withoutRepositoryVariables(env),
  );
  if (read.code === 1) return {};
  if (read.code !== 0) return undefined;
  const identity: GitIdentity = {};
  for (const line of read.stdout.split('\n')) {
    const space = line.indexOf(' ');
    const key = space < 0 ? line : line.slice(0, space);
    const value = space < 0 ? '' : line.slice(space + 1);
    if (key === 'user.name') identity.name = value;
    else if (key === 'user.email') identity.email = value;
  }
  return identity;
}
