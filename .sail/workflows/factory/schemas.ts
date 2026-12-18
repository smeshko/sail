// The factory's contracts, shared by its stages and the workflow: the plan it loads, and why an implement pass didn't
// stand. What a plan carries lives in packages/sail-workflows/lib/plan.ts, beside groom, which writes it.
import { z } from 'sail';
import { AttachedPlan } from 'sail-workflows/lib/plan';
import { Validation } from 'sail-workflows/stages/validate/stage';

/** What load-plan found: the plan attached last, or none, with why. */
export const LoadedPlan = z.object({ plan: AttachedPlan.nullable(), note: z.string() });

/** What every committing stage needs to write a commit subject the way this repository does. */
export const CommitInfo = z.object({ ticketKey: z.string(), slug: z.string(), scope: z.string() });

/** What check-tasks saw: each of the plan's tasks, implemented or not, with what showed it. */
export const TasksChecked = z.object({
  tasks: z
    .array(
      z.object({
        id: z.string(),
        implemented: z.boolean(),
        /** The commit and the files that implement it, or what is missing. */
        evidence: z.string(),
      }),
    )
    .min(1),
});

/**
 * What jev-tasks asked Jev: whether it could, why not when it couldn't, the clear-yes threshold, each task's
 * probability of yes, and the TasksChecked it stands in for when every task is a clear yes (null otherwise).
 */
export const TasksAsked = z.object({
  asked: z.boolean(),
  note: z.string(),
  threshold: z.number(),
  answers: z.array(z.object({ id: z.string(), yes: z.number() })),
  checked: TasksChecked.nullable(),
});

/** Why the last implement pass didn't stand: its validation failed, or a task isn't implemented. */
export const PassFeedback = z.object({
  validation: Validation.nullable(),
  tasks: TasksChecked.nullable(),
});

/** factory's numbers, `settings.json` beside its workflow. */
export const Settings = z
  .object({
    /**
     * The probability of yes at or above which Jev's answer to a task is clear: just above Jev's highest yes on a task
     * the check agent found not implemented, and never below 0.8 (ADW-396). On 51 live check-tasks calls (123 tasks)
     * the agent said no once, where Jev's yes was 0.58, so the floor holds: no false yeses, and 23 of the 51 calls Jev
     * could have answered. A replay on `jev-1.14.0` (199 calls, 561 tasks) skipped 158 calls with 0 wrong against the
     * agent. But with a task's test diffs emptied, 13 of 245 tasks were still at 0.8 or more and 4 at 0.95, so no
     * threshold closes that hole: the test check (`unchangedTests`) does. And 8 of 60 requests flip across 0.8 over 5
     * repeats. Measure again as noes come in.
     */
    clearYes: z.number().min(0).max(1),
  })
  .strict();
