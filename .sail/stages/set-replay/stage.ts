// set-replay: scores the replay set under the run's own definition and under it with the pull request's changed review prompts
// and settings files laid over it, through the scoring command (scripts/replay-set.ts). It always ends passed: a replay
// that is not clean says why in its output, and the review reports that rather than failing.
import { script, value } from 'sail';
import { ReplayChanges, Replayed } from '../../lib/review/schemas';

export const setReplay = script('set-replay', {
  run: './run.sh',
  consumes: { changes: value(ReplayChanges) },
  output: Replayed,
  exitCodes: { passed: [0], failed: [] },
  // The scoring command runs agent sessions on the configured harness.
  env: ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'],
  timeoutSeconds: 3600,
});
