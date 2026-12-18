// ship-criteria: the ship criteria code can check on the branch's diff against origin/staging: at most 3 files and 100
// changed lines outside `test/`, and no excluded path (lib/ship-criteria.mjs). Exits 0 when they hold, 1 with each miss named.
import { script, z } from 'sail';

export const ShipCriteria = z.object({
  ok: z.boolean(),
  /** Every path the branch changed. */
  paths: z.array(z.string()),
  /** The files and the changed lines outside `test/`. */
  files: z.number().int(),
  lines: z.number().int(),
  /** Each criterion the diff misses, as a sentence. */
  missed: z.array(z.string()),
});

export const shipCriteria = script('ship-criteria', {
  run: './run.sh',
  output: ShipCriteria,
  exitCodes: { passed: [0], failed: [1] },
});
