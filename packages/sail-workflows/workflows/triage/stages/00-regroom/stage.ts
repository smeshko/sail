// regroom: lists the unstarted tickets labelled `groomed`, and for each one whose latest groom comment holds the
// `sail:groom-waits` marker (a held plan) and whose prerequisites are all done, puts `groom` back on it, takes `groomed`
// off and comments, so groom plans it against the code its prerequisites changed. A held ticket with an open prerequisite is left
// as it is, and so is a `groomed` ticket that groom ended for another reason.
import { script, value, z } from 'sail';
import { Regroomed } from '../../schemas';

export const regroom = script('regroom', {
  run: './run.sh',
  ports: ['ticket-source'],
  consumes: {
    /** The labels by role the builder renamed, when any is. */
    labelRoles: value(z.record(z.string(), z.string())).optional(),
  },
  output: Regroomed,
  exitCodes: { passed: [0], failed: [] },
});
