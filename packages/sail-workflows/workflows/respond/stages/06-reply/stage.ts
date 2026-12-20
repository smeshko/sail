// reply: answers the person's comments on the pull request, one line each, with the cutoff the next run starts after,
// then takes the respond label off. With nothing left open the reviewed label goes on, and a person merges; otherwise
// needs-human does. Putting the respond label back answers the comments made since.
import { script, value, z } from 'sail';
import { PullRequestRef } from '../../../../stages/file-follow-ups/stage';

/** How one ask ended: what it was, and the fix's commit and note, or why it is still open. */
export const Answer = z.object({
  id: z.string(),
  file: z.string(),
  title: z.string(),
  resolved: z.boolean(),
  commit: z.string().nullable(),
  note: z.string(),
});

export const reply = script('reply', {
  run: './run.sh',
  ports: ['codehost'],
  consumes: {
    pr: value(PullRequestRef),
    /** The respond label, which comes off. */
    label: value(z.string()),
    /** The label a pull request with nothing left open carries. */
    reviewed: value(z.string()),
    /** The label a pull request with something left open carries, when it is not `needs-human`. */
    needsHuman: value(z.string()).optional(),
    headSha: value(z.string()),
    /** The newest ask's time, or the last cutoff with none: the next run's asks are those after it. Null for no marker. */
    through: value(z.string().nullable()),
    answers: value(z.array(Answer)),
    /** What else is open: a failed validation, or a problem the fixes made. */
    open: value(z.array(z.string())),
  },
  output: z.object({ replied: z.boolean(), labelled: z.string() }),
  exitCodes: { passed: [0], failed: [] },
});
