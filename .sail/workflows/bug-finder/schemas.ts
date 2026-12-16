// The bug finder's contracts: what the finder returns, what the evidence check keeps, and what the selector judges.
import { z } from 'sail';

/** One place a candidate points at, and what it shows. */
export const Evidence = z.object({
  /** Relative to the workspace's root. */
  file: z.string().min(1),
  line: z.number().int().min(1),
  shows: z.string().min(1),
});

/** A bug the finder claims to have found. */
export const Candidate = z.object({
  title: z.string().max(120),
  description: z.string(),
  /** How a person reaches the bug: the command, the input or the code path that triggers it. */
  trigger: z.string().min(1),
  evidence: z.array(Evidence).min(1),
});
export type Candidate = z.infer<typeof Candidate>;

/** What `find-bugs` submits: zero is a good answer. */
export const Candidates = z.object({ candidates: z.array(Candidate).max(3) });

/** What `check-evidence` found: the candidates whose citations exist, and those it dropped with the problems. */
export const Checked = z.object({
  kept: z.array(Candidate),
  dropped: z.array(z.object({ title: z.string(), problems: z.array(z.string()) })),
});

/** The selector's verdict on one kept candidate: the rubric's five points, each true or false. */
export const Judged = z.object({
  /** The index of the candidate in the kept list. */
  candidate: z.number().int(),
  /** The bug is real. */
  real: z.boolean(),
  /** The cited lines show it. */
  shown: z.boolean(),
  /** The stated trigger reaches it. */
  reached: z.boolean(),
  /** No open ticket covers it. */
  uncovered: z.boolean(),
  /** It is worth a ticket. */
  worth: z.boolean(),
  why: z.string(),
});

export const Selection = z.object({
  judged: z.array(Judged),
  /** The index of the one candidate chosen, or null when none passes the rubric. */
  selected: z.number().int().nullable(),
});
export type Selection = z.infer<typeof Selection>;
