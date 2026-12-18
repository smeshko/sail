// replay-changes: names the review prompts and review settings files the pull request's head changes against its base,
// at no cost. The review calls the set-replay stage only when it names one.
import { script, value, z } from 'sail';
import { ReplayChanges } from '../../lib/review/schemas';

export const replayChanges = script('replay-changes', {
  run: './run.sh',
  consumes: { base: value(z.string()) },
  output: ReplayChanges,
  exitCodes: { passed: [0], failed: [] },
});
