// local: the repository's own stage, as a stub.
import { script, z } from 'sail';

export const local = script('local', {
  run: './run.sh',
  output: z.object({ ok: z.boolean() }),
  exitCodes: { passed: [0], failed: [1] },
});
