// proving-test: whether a test the branch changed fails once the fix is taken out (lib/proving-test.mjs), in a scratch
// worktree. Exits 0 when it does, 1 when the tests pass without the fix or the change has no test or no fix.
import { script, value, z } from 'sail';

export const ProvingTest = z.object({
  ok: z.boolean(),
  /** The test files it ran without the fix. */
  tests: z.array(z.string()),
  reason: z.string(),
});

export const provingTest = script('proving-test', {
  run: './run.sh',
  /** The base branch: a builder's `base` when it is not `staging`. */
  consumes: { baseBranch: value(z.string()).optional() },
  output: ProvingTest,
  exitCodes: { passed: [0], failed: [1] },
  // It installs dependencies in the scratch worktree before it runs the tests.
  timeoutSeconds: 1800,
});
