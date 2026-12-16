// trial: for each family of direct dependencies that brings a vulnerable transitive package in, makes the trial update
// on a copy of the lockfile and audits again, then hands on only the advisories some update clears. An advisory no tried
// update clears goes to the verdicts file with the versions tried and is filed nowhere. A trial that fails leaves its
// advisories out of this run: nothing is filed or remembered for them, and the stage still ends `passed`.
import { script, value } from 'sail';
import { Audited, Settings, Trial } from '../../schemas';

export const trial = script('trial', {
  run: './run.sh',
  consumes: { audited: value(Audited), limits: value(Settings) },
  output: Trial,
  exitCodes: { passed: [0], failed: [] },
});
