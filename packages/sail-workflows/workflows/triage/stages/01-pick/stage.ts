// pick: lists the tickets and pull requests left at `needs-human`, reads each one's comments and the run directories,
// and picks the untriaged item whose last run is the oldest. Writes `trail.md`: the item's title, description and
// comments wrapped as untrusted input, then each of its runs, oldest first, with the calls that failed. With nothing
// to triage its item is null and it writes a one-line trail.
import { script, value, z } from 'sail';
import { Picked } from '../../schemas';

export const pick = script('pick', {
  run: './run.sh',
  ports: ['ticket-source', 'codehost'],
  consumes: {
    /** The labels by role the builder renamed, and the label a ticket left to a person carries, when not sail's. */
    labelRoles: value(z.record(z.string(), z.string())).optional(),
    needsHuman: value(z.string()).optional(),
  },
  produces: { 'trail.md': 'file' },
  output: Picked,
  exitCodes: { passed: [0], failed: [] },
});
