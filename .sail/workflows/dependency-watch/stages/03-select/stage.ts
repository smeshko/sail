// select: reads the verdicts file (an entry carrying `uncleared` is no reach verdict), leaves out the fixes whose every advisory has a fresh unreachable verdict and hands
// reach the first `maxJudged` of the rest, never judged first, then expired, each worst first. The rest are deferred.
import { script, value } from 'sail';
import { Fixes, Selected, Settings } from '../../schemas';

export const select = script('select', {
  run: './run.sh',
  consumes: { fixes: value(Fixes), limits: value(Settings) },
  output: Selected,
  exitCodes: { passed: [0], failed: [] },
});
