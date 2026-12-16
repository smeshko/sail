// hello: a stage of the fixture's workflow package. Its output is the text of the message file beside it.
import { script, z } from 'sail';

export const hello = script('hello', {
  run: './run.sh',
  output: z.object({ text: z.string() }),
  exitCodes: { passed: [0], failed: [1] },
});
