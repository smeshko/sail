// open: shared by the factory and the chore workflow. Each caller names the review its pull request gets, by its labels: `factory` for the full review, `review-light` for the light one, `review-light` and `hotfix` for a hotfix; none, with `draft`, opens a draft no review takes. Pushes the run's branch and opens the pull request into the base branch, `baseBranch` (staging when unbound), on the code host the repository configures.
// A ticket comment or move that still fails after its retries is reported in the output with its backfill command, not
// fatal: the pull request is open by then.
import { file, script, value, z } from 'sail';

export const PrInfo = z.object({ number: z.number().int(), url: z.string(), draft: z.boolean() });

export const Opened = PrInfo.extend({
  ticket: z.object({ commented: z.boolean(), moved: z.boolean(), backfill: z.array(z.string()) }),
});

export const open = script('open', {
  run: './run.sh',
  ports: ['codehost', 'ticket-source'],
  // The title and the ticket key as plain text, so the script reads them with no JSON parser.
  consumes: {
    title: value(z.string().max(120)),
    body: file('pr-body.md'),
    ticketKey: value(z.string()),
    labels: value(z.array(z.string().min(1))),
    draft: value(z.boolean()).optional(),
    /** The branch the pull request goes into: a builder's `base` when it is not `staging`. */
    baseBranch: value(z.string()).optional(),
  },
  output: Opened,
  // A pull request that could not be opened is an error, never a verdict: no exit code means failed.
  exitCodes: { passed: [0], failed: [] },
});
