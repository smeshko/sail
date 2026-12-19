// propose-memory: shared by the review and groom workflows, after a call whose files hold `memory-proposal.json`. It checks
// the proposed memory entry for a leak and for sameness, commits it on the standing memory pull request's branch,
// `sail/memory-<name>`, in a detached worktree of its own, and opens that pull request, labelled `needs-human`, when none
// is open. It never forces a push, retries one refused push once, and ends 0 whether it proposed or dropped, so the
// caller goes on whatever it returns.
import { file, script, value, z } from 'sail';

export const Proposed = z.object({
  outcome: z.enum(['proposed', 'dropped']),
  /** The entry's id: only for a proposed entry, never for a drop, since a leaked entry's text may be its id. */
  id: z.string().optional(),
  /** The standing pull request's number and URL, for a proposed entry. */
  pr: z.number().int().optional(),
  url: z.string().optional(),
  /** Why an entry was dropped. */
  reason: z.enum(['same', 'leak', 'leak_unchecked', 'push_refused', 'invalid']).optional(),
});

export const proposeMemory = script('propose-memory', {
  run: './run.sh',
  ports: ['codehost', 'jev'],
  consumes: {
    memory: value(z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/)),
    proposal: file('memory-proposal.json'),
    thresholds: value(z.object({ leakYes: z.number() })),
    /** The label the memory pull request carries, when it is not `needs-human`. */
    needsHuman: value(z.string()).optional(),
    /** The branch the memory pull request goes into, when it is not `staging`. */
    baseBranch: value(z.string()).optional(),
  },
  output: Proposed,
  exitCodes: { passed: [0], failed: [] },
});
