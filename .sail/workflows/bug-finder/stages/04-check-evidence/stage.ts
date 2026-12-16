// check-evidence: the code half of the evidence rule. Every file a candidate cites must exist in the workspace and
// hold the cited line; a candidate that cites one that doesn't is dropped, whatever the finder believed.
import { script, value } from 'sail';
import { Candidates, Checked } from '../../schemas';

export const checkEvidence = script('check-evidence', {
  run: './run.sh',
  consumes: { candidates: value(Candidates) },
  output: Checked,
  exitCodes: { passed: [0], failed: [] },
});
