// focus: the files the bug finder reads this run: one directory's, at most five, picked from the run id (focus.mjs).
import { script, z } from 'sail';

export const Focus = z.object({
  /** What the files were picked with: the run id. */
  seed: z.string(),
  /** The one directory they are in, or empty when the tree has nothing to read. */
  directory: z.string(),
  files: z.array(z.string()),
});

export const focus = script('focus', {
  run: './run.sh',
  output: Focus,
  exitCodes: { passed: [0], failed: [] },
});
