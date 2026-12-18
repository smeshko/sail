// report: comments the review on the pull request: the judge's summary, each finding and its verdict, each criterion the judge answered, the fix rounds,
// and what is still open, with the reviewers' nits listed. The comment is shortened to fit what a host accepts; REVIEW.md keeps the full report. A review that left findings open, or one too thin to trust, also takes the designation label
// off, so the watcher doesn't review the pushed head again. It also says what the run's agent sessions cost up to now, read from
// the run directory's events.ndjson (found above its output folder), so a light review's saving shows on the pull request.
import { script, value, z } from 'sail';
import { ReviewRecord } from '../../lib/review/schemas';
import { PullRequestRef } from '../file-follow-ups/stage';

export const report = script('report', {
  run: './run.sh',
  ports: ['codehost'],
  consumes: {
    record: value(ReviewRecord),
    pr: value(PullRequestRef),
    label: value(z.string()),
    /** The label a pull request left to a person carries, when it is not `needs-human`. */
    needsHuman: value(z.string()).optional(),
  },
  produces: { 'REVIEW.md': 'file', 'COMMENT.md': 'file' },
  output: z.object({ unlabelled: z.boolean() }),
  exitCodes: { passed: [0], failed: [] },
});
