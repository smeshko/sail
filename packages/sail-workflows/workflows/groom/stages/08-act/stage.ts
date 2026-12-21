// act: attaches the plan when there is one, then comments the judge's report on the ticket, the plan's risk and tasks,
// the open questions it renders from the verdict (each with its options, the recommended one marked) and what was done
// to it, then puts the outcome label on (`groomed`, `manual`, `open-questions`, or the labels of its ticket route: `chore`, or `planned` with `factory`) and takes the
// designation label off last, so the watcher grooms a ticket once. It makes no claim, only the actions it is given (the
// plan is attached and the report posted once per run, and the label swap is tried three times, a second apart): a
// `cancel` moves the ticket to canceled, a `duplicate` relates it as one, which cancels it, and a `merge` rewrites the
// surviving ticket's description and marks each absorbed ticket a duplicate of it, and a `split` files each slice as a
// ticket of its own, relates it to this one, blocks each by the one before it and this one by the last. The attached plan.md ends with its
// AttachedPlan trailer, the factory's way back to the plan. A verdict with `waitsOn` is a held plan: no plan is attached,
// the comment names the open prerequisites under `## Waits on` and ends with the groom-waits marker, and the ticket ends `groomed`.
// With `moveReady` bound, a ticket left ready for work (`routed` or `planned`) moves from an unstarted state, a backlog
// one included, to the team's unstarted state, such as Todo.
import { file, script, value, z } from 'sail';
import { Acted, LabelGroups, Verdict } from '../../schemas';

export const act = script('act', {
  run: './run.sh',
  ports: ['ticket-source'],
  consumes: {
    ticketKey: value(z.string()),
    report: file('report.md'),
    actions: value(Verdict),
    label: value(z.string()),
    /** The outcome and route labels by role, when the builder names any other than the role's own name. */
    labels: value(z.record(z.string(), z.string())).optional(),
    /** The label groups, when the builder names a repository's own: a `labels` action takes off a group's others. */
    labelGroups: value(LabelGroups).optional(),
    /** Whether a ticket left ready for work (`routed` or `planned`) moves from an unstarted state to the team's unstarted one. */
    moveReady: value(z.boolean()).optional(),
    plan: file('plan.md').optional(),
  },
  output: Acted,
  // A comment, an attachment or a label that could not be written is an error, never a verdict: no exit code means
  // failed.
  exitCodes: { passed: [0], failed: [] },
});
