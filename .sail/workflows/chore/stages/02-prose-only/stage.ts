// prose-only: the chore workflow's guard in code. Lists what the branch changed against origin/staging and fails when
// any path is not prose, or when nothing changed: an agent that changed code met a ticket the criteria misjudged.
import { script, z } from 'sail';

export const ProseOnly = z.object({
  ok: z.boolean(),
  /** Every path the branch changed. */
  paths: z.array(z.string()),
  /** The paths that are not prose. */
  outside: z.array(z.string()),
});

export const proseOnly = script('prose-only', {
  run: './run.sh',
  output: ProseOnly,
  exitCodes: { passed: [0], failed: [1] },
});
