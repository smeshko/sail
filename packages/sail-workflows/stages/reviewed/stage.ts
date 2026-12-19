// reviewed: a review that a person merges ends here, once nothing is left open: it comments that the pull request is
// reviewed at its pushed head, takes the designation label off, so the watcher doesn't review the pushed fixes again,
// and puts the reviewed label on. Putting the designation label back reviews it again.
import { script, value, z } from 'sail';
import { PullRequestRef } from '../file-follow-ups/stage';

export const reviewed = script('reviewed', {
  run: './run.sh',
  ports: ['codehost'],
  consumes: {
    pr: value(PullRequestRef),
    label: value(z.string()),
    /** The label a reviewed pull request carries. */
    reviewed: value(z.string()),
    headSha: value(z.string()),
  },
  output: z.object({ labelled: z.boolean() }),
  exitCodes: { passed: [0], failed: [] },
});
