// ship-criteria: the ship criteria code can check on the branch's diff against the base branch: at most 3 files and 100
// changed lines outside `test/`, and no excluded path: sail's (lib/ship-criteria.mjs), or the builder's `shipExcluded`. Exits 0 when they hold, 1 with each miss named.
import { script, value, z } from 'sail';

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

/** The paths a hotfix may not change, each with why, when the builder was given the repository's own list. */
const ExcludedPaths = z.array(z.object({ path: z.string(), why: z.string() }));

export const shipCriteria = script('ship-criteria', {
  run: './run.sh',
  consumes: {
    shipExcluded: value(ExcludedPaths).optional(),
    /** The base branch: a builder's `base` when it is not `staging`. */
    baseBranch: value(z.string()).optional(),
  },
  output: ShipCriteria,
  exitCodes: { passed: [0], failed: [1] },
});
