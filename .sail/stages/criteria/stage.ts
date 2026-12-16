// criteria: picks the criteria files whose `paths` match the pull request's changed paths, and every criterion marked
// `always`, from the run's own `.sail/expertise/`. A malformed file or an id two files hold ends the call in error. The judge
// answers each criterion it picks, by id.
import { script, value, z } from 'sail';
import { PickedCriteria } from '../../lib/review/schemas';

export const criteria = script('criteria', {
  run: './run.sh',
  consumes: { base: value(z.string()) },
  output: PickedCriteria,
  exitCodes: { passed: [0], failed: [] },
});
