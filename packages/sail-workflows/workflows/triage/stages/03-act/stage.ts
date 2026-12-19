// act: reads the item again and does nothing once `needs-human` is off it; otherwise comments the diagnosis on the
// item (the cause, each quote with where it is from, the next step and the triage marker) and, when code allows it,
// requeues the item: the designation label back, `needs-human` off, and a ticket moved to unstarted. The comment goes
// first, so the marker exists before the item can run again. A comment that fails ends the stage `failed` and changes
// no label; a requeue call that fails puts back what the requeue changed,
// posts a correcting comment and ends the stage `failed`.
import { file, script, value, z } from 'sail';
import { Acted, Diagnosis, Item } from '../../schemas';

export const act = script('act', {
  run: './run.sh',
  ports: ['ticket-source', 'codehost'],
  consumes: {
    item: value(Item),
    diagnosis: value(Diagnosis),
    trail: file('trail.md'),
    /** The label a ticket left to a person carries, when not sail's. */
    needsHuman: value(z.string()).optional(),
  },
  produces: { 'triage.md': 'file' },
  output: Acted,
  exitCodes: { passed: [0], failed: [1] },
});
