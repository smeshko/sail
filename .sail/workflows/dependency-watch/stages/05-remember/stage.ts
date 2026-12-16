// remember: writes the verdicts file from the run's judgments (the `uncleared` entries `trial` wrote stay), so a later run's select leaves out what this one judged
// unreachable. A file it can't write is reported, not an error: the next run judges again.
import { script, value } from 'sail';
import { Fixes, Reach, Remembered } from '../../schemas';

export const remember = script('remember', {
  run: './run.sh',
  consumes: { audited: value(Fixes), fixes: value(Fixes), reach: value(Reach) },
  output: Remembered,
  exitCodes: { passed: [0], failed: [] },
});
