// look: the sweep's one look, as a stub. It finds nothing, and needs no ticket file.
import { script, z } from 'sail';

export const look = script('look', {
  run: './run.sh',
  output: z.object({ found: z.number().int() }),
  exitCodes: { passed: [0], failed: [1] },
});
