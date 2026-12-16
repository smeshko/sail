// pick-areas: reads the cookbook's classes, lists the code's areas and picks this run's from the coverage record
// (pick.mjs). A broken cookbook exits 1, which fails the run: the workflow is broken, not the code.
import { script } from 'sail';
import { Picked } from '../../schemas';

export const pickAreas = script('pick-areas', {
  run: './run.sh',
  output: Picked,
  exitCodes: { passed: [0], failed: [1] },
});
