// sync-staging: a factory retry continues a branch an earlier attempt pushed, whose base may have moved since (ADW-688).
// This merges the base branch (origin/staging, or the builder's `base`) into the workspace's branch when the base has
// moved past it, and backs out of a conflict, naming the paths, so the workflow can hand the ticket over with nothing
// pushed.
import { script, value, z } from 'sail';

export const Synced = z.object({
  /** The base had moved past the branch, and a merge of it was made or tried. */
  moved: z.boolean(),
  /** The base's tip as the workspace's fetch left it, or null when there is no such ref. */
  baseSha: z.string().nullable(),
  /** The paths the merge conflicted on, the merge aborted: empty when it committed cleanly or had nothing to do. */
  conflicts: z.array(z.string()),
});

export const syncStaging = script('sync-staging', {
  run: './run.sh',
  consumes: {
    ticketKey: value(z.string()),
    /** The base branch: a builder's `base` when it is not `staging`. */
    baseBranch: value(z.string()).optional(),
  },
  output: Synced,
  exitCodes: { passed: [0], failed: [] },
});
