// triage's contracts: the held tickets regroom gave back to groom; the item pick chose and what pick hands the workflow;
// act adds the diagnosis and its result.
import { z } from 'sail';

/** A run as pick read it from the runs folder. */
export const LastRun = z.object({
  runId: z.string(),
  workflow: z.string(),
  status: z.string(),
  stopReason: z.string().nullable(),
});

/** One ticket or pull request left at `needs-human`, with what code knows of its last run. */
export const Item = z.object({
  kind: z.enum(['ticket', 'pr']),
  /** The ticket key, or the pull request's number as text. */
  ref: z.string(),
  title: z.string(),
  url: z.string(),
  /** A ticket's state type; null for a pull request. */
  stateType: z.string().nullable(),
  lastRun: LastRun.nullable(),
  /** The designation label a requeue puts back, from the last run's workflow; null when none is known. */
  label: z.string().nullable(),
  requeueAllowed: z.boolean(),
  requeuedBefore: z.boolean(),
});
export type Item = z.infer<typeof Item>;

export const Picked = z.object({ item: Item.nullable(), waiting: z.number().int() });
export type Picked = z.infer<typeof Picked>;

export const Cause = z.enum(['transient', 'code', 'review', 'workflow', 'ticket']);

/** The agent's diagnosis: one cause, evidence quoted from the trail, and one next step for a person. */
export const Diagnosis = z.object({
  cause: Cause,
  evidence: z.array(z.object({ quote: z.string(), from: z.string() })).min(1),
  nextStep: z.string(),
});
export type Diagnosis = z.infer<typeof Diagnosis>;

/** What act did: whether its comment was posted, whether it requeued the item, and why not when it didn't. */
export const Acted = z.object({ commented: z.boolean(), requeued: z.boolean(), why: z.string() });
export type Acted = z.infer<typeof Acted>;

/** What regroom did: the held tickets it gave back to groom, the ones still waiting on an open prerequisite, and the ones it skipped. */
export const Regroomed = z.object({
  regroomed: z.array(z.string()),
  waiting: z.array(z.string()),
  skipped: z.array(z.string()),
});
export type Regroomed = z.infer<typeof Regroomed>;
