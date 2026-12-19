// The three permission profiles every agent stage of this .sail/ runs under, so a command the agents reach for is
// allowed once, here, and not stage by stage. What guards a run is the worktree it works in, the write globs, the
// engine's deny set, and the outward actions (push, pull request, merge, ticket moves) living in script stages: so a
// stage may run any command, and `deny` names only what reaches out of the run or, for `readonly`, changes the branch.
// `reader` runs no command at all: review's judge and reviewers read files and judge, and have no shell to deny.
import type { Permissions } from 'sail';

/**
 * What no agent of this repository runs: anything that reaches outside the run, or another process on the machine. A
 * builder's `testCommands` (lib/builder.ts) take exactly the patterns they name back out, call by call, through the
 * call's `allow`: `['npm test *']` lets an agent run `npm test`, and `npm install` and `npx` stay denied.
 */
const OUTWARD = [
  'git push *',
  'git remote *',
  'git worktree *',
  'git config *',
  'gh *',
  'curl *',
  'wget *',
  'ssh *',
  'scp *',
  'rsync *',
  'nc *',
  // Cloud CLIs act on a project outside the run: a deploy, a database write, a secret read.
  'firebase *',
  'gcloud *',
  'gsutil *',
  'npm *',
  'npx *',
  'bun publish *',
  'bun pm *',
  'sail *',
  'bin/sail *',
  'security *',
  'open *',
  'osascript *',
  'kill *',
  'pkill *',
  'killall *',
];

/**
 * A stage that reads the change and writes only its own files: it runs tests and any read it needs, and never commits,
 * moves files, installs or rewrites the branch.
 */
export const readonly: Permissions = {
  read: ['**'],
  write: ['$STAGE_OUT/**'],
  commands: ['*'],
  deny: [
    ...OUTWARD,
    'git add *',
    'git commit *',
    'git rm *',
    'git mv *',
    'git restore *',
    'git stash *',
    'git reset *',
    'git rebase *',
    'git merge *',
    'git cherry-pick *',
    'git revert *',
    'git am *',
    'git apply *',
    'git tag *',
    'bun add *',
    'bun install *',
    'bun remove *',
    'bun update *',
    'bun run fix *',
    'bun run types *',
    'bun run golden *',
    'rm *',
    'mv *',
    'sed -i*',
  ],
};

/** A stage that reads and judges: it reads any file and writes only its own, with no shell, so there is nothing to deny. */
export const reader: Permissions = {
  read: ['**'],
  write: ['$STAGE_OUT/**'],
  commands: [],
};

/**
 * A stage that changes the branch: it writes any path of the repository (never .git), commits, adds a dependency and
 * runs anything else, but never pushes or reaches outside the run. Review's gate-file hand-off is the guard on what it
 * changes; a repository that wants a deny list adds `!` globs to `write`. Files go with `git rm` and `git mv`, so a
 * removal is always in a commit.
 */
export const builder: Permissions = {
  read: ['**'],
  write: ['**', '$STAGE_OUT/**'],
  commands: ['*'],
  deny: [...OUTWARD, 'rm *'],
};

/** `profile` with `tools` added, such as WebFetch for a stage that reads an outside API's docs. */
export function withTools(profile: Permissions, tools: readonly string[]): Permissions {
  return { ...profile, tools: [...(profile.tools ?? []), ...tools] };
}
