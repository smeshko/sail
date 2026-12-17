// sync-staging: a factory retry continues a branch an earlier attempt pushed, whose base may have moved since (ADW-688).
// This merges origin/staging into the workspace's branch when staging has moved past it, and backs out of a conflict,
// naming the paths, so the workflow can hand the ticket over with nothing pushed.
import { script, value, z } from 'sail';

export const Synced = z.object({
  /** Staging had moved past the branch, and a merge of it was made or tried. */
  moved: z.boolean(),
  /** Staging's tip as the workspace's fetch left it, or null when there is no such ref. */
  baseSha: z.string().nullable(),
  /** The paths the merge conflicted on, the merge aborted: empty when it committed cleanly or had nothing to do. */
  conflicts: z.array(z.string()),
});

export const syncStaging = script('sync-staging', {
  run: './run.sh',
  consumes: { ticketKey: value(z.string()) },
  output: Synced,
  exitCodes: { passed: [0], failed: [] },
});
