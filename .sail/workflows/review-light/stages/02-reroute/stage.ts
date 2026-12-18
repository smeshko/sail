// reroute: sends a pull request to another review: it comments why, takes the label `from` off and puts `to` on, so the
// watcher of the other review takes it on its next poll. A port call that fails makes the step an error, never a pass. review-light uses it for a pull request
// that changes files that are not prose, or a hotfix that misses the ship criteria, which the full review takes.
import { script, value, z } from 'sail';
import { PullRequestRef } from 'sail-workflows/stages/file-follow-ups/stage';

export const reroute = script('reroute', {
  run: './run.sh',
  ports: ['codehost'],
  consumes: {
    pr: value(PullRequestRef),
    from: value(z.string().min(1)),
    to: value(z.string().min(1)),
    outside: value(z.array(z.string())),
    // The comment's second paragraph, in place of the sentence about prose: a hotfix says which criteria it missed.
    why: value(z.string()).optional(),
  },
  output: z.object({ rerouted: z.boolean() }),
  exitCodes: { passed: [0], failed: [] },
});
