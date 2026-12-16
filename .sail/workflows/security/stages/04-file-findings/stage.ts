// file-findings: files each confirmed finding as a ticket through `sail port ticket-source create`, high severity
// first, at most three, labelled `bug` and `groom` (file.mjs). A finding that duplicates an open ticket is skipped, and
// a ticket that can't be filed is reported, not fatal.
import { script, value, z } from 'sail';
import { FiledFindings, Finding } from '../../schemas';

export const fileFindings = script('file-findings', {
  run: './run.sh',
  ports: ['ticket-source', 'jev'],
  consumes: { findings: value(z.object({ findings: z.array(Finding) })) },
  output: FiledFindings,
  exitCodes: { passed: [0], failed: [] },
});
