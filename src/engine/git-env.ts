// The environment variables that tie git to one repository: what `git rev-parse --local-env-vars` lists, but the
// user's own `-c` config (`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`), which git keeps when it enters another
// repository too. git exports them to its hooks, so a sail started from a hook would point every git it starts at the
// clone, its index and HEAD included, whatever directory that git runs in. The Workspace adapters' git, the fake code
// host's git and every script step outside the clone go without them. A stage run in isolation keeps them, since it
// runs in the clone.
//
// It also builds the git ceiling a step's git starts under, so it stops at the run directory.

import { realpathSync } from 'node:fs';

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
  const read = await readConfig(cwd, ['config', '--local', '--get-regexp', '^user\\.(name|email)$'], env);
  if (read === undefined) return undefined;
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

/** How long a read of the clone's config may take before it is killed and counted as no answer. */
const READ_TIMEOUT_MS = 30_000;

/**
 * What a local `git <args>` in `cwd` printed: empty when it found none of what it looked for (exit 1), `undefined` when
 * it failed, timed out or could not start. The engine's own spawn, never prompting, so the engine needs no adapter.
 */
async function readConfig(
  cwd: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): Promise<{ stdout: string } | undefined> {
  try {
    const child = Bun.spawn(['git', ...args], {
      cwd,
      env: { ...withoutRepositoryVariables(env), GIT_TERMINAL_PROMPT: '0' },
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'ignore',
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), READ_TIMEOUT_MS);
    try {
      const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      if (code === 1) return { stdout: '' };
      return code === 0 ? { stdout } : undefined;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // No such directory to run in.
    return undefined;
  }
}
