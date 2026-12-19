// keep-work: pushes the run's branch, $BRANCH, when it holds commits beyond the base branch, so a failed run's work
// isn't lost with its worktree. It opens no pull request. A branch with nothing beyond the base, or a push that fails, is no error.
import { script, value, z } from 'sail';

export const KeptWork = z.object({ pushed: z.boolean(), branch: z.string() });

export const keepWork = script('keep-work', {
  run: './run.sh',
  ports: ['codehost'],
  /** The base branch: a builder's `base` when it is not `staging`. */
  consumes: { baseBranch: value(z.string()).optional() },
  output: KeptWork,
  exitCodes: { passed: [0], failed: [] },
});
