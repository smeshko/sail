// asks: what people asked of the pull request since sail last answered it, one finding each: a conversation comment, a
// review comment on a line of the change, or a review's summary that asks for changes or comments. Sail's own comments
// are never asks, and with `people` bound only those logins' are. It fails when there is nothing to answer.
import { script, value, z } from 'sail';
import { NumberedFinding } from '../../../../lib/review/schemas';
import { PullRequestRef } from '../../../../stages/file-follow-ups/stage';

export const Asks = z.object({
  findings: z.array(NumberedFinding),
  /** The cutoff the last reply recorded, or null when sail never answered: every ask is after it. */
  after: z.string().nullable(),
  /** When the newest ask was made, which the reply records so the next run starts after it; null with none. */
  through: z.string().nullable(),
  /** The asks left out because their author is not in `people`, by login. */
  skipped: z.array(z.string()),
});

export const asks = script('asks', {
  run: './run.sh',
  ports: ['codehost'],
  consumes: {
    pr: value(PullRequestRef),
    /** The logins whose comments are asks: everyone's when empty. */
    people: value(z.array(z.string())),
  },
  output: Asks,
  exitCodes: { passed: [0], failed: [1] },
});
