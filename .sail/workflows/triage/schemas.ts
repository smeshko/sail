// triage's contracts: the item pick chose and what pick hands the workflow; act adds the diagnosis and its result.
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
