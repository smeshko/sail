// prose-changes: review-light's guard in code. Lists what the pull request changes against its base up to a named head
// and fails when any path is not prose (packages/sail-workflows/lib/prose.mjs). An empty change passes: validation decides what that
// is worth. The light review calls it, for a pull request not labelled `hotfix`, before any reviewer and again on the
// head about to merge; a pull request labelled `hotfix` gets `hotfix-changes` at those points instead.
import { script, value, z } from 'sail';
import { PullRequestRef } from 'sail-workflows/stages/file-follow-ups/stage';

export const ProseChanges = z.object({
  ok: z.boolean(),
  /** Every path the pull request changes. */
  paths: z.array(z.string()),
  /** The paths that are not prose. */
  outside: z.array(z.string()),
});

export const proseChanges = script('prose-changes', {
  run: './run.sh',
  ports: ['codehost'],
  consumes: { pr: value(PullRequestRef), headSha: value(z.string()) },
  output: ProseChanges,
  exitCodes: { passed: [0], failed: [1] },
});
