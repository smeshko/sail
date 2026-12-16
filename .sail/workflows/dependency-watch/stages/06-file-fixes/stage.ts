// file-fixes: files one ticket per direct dependency to update (a family whose trial update clears a reachable fix) or
// per reachable direct package, worst severity first, at most two a run, through `sail port ticket-source create`.
// The rest are reported, not filed: a later run files them.
import { script, value } from 'sail';
import { Filed, Fixes, Reach, Trial } from '../../schemas';

export const fileFixes = script('file-fixes', {
  run: './run.sh',
  ports: ['ticket-source'],
  consumes: { fixes: value(Fixes), reach: value(Reach), trial: value(Trial) },
  output: Filed,
  exitCodes: { passed: [0], failed: [] },
});
