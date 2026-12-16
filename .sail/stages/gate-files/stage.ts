// gate-files reports the gate files a pull request changes and names the hand-over reason, or none: only a change whose
// gate files are all review settings files, with a clean replay on the head about to merge, may merge without a person
// (.sail/lib/review/replay.mjs). The workflow hands over on `handOver`.
import { script, value, z } from 'sail';
import { Replayed } from '../../lib/review/schemas';
import { PullRequestRef } from '../file-follow-ups/stage';

/** The replay the review scored and the head it ran on. */
export const GateReplay = z.object({ head: z.string(), result: Replayed.nullable() });

export const GateFiles = z.object({
  base: z.string(),
  touched: z.array(z.string()),
  handOver: z.string().nullable(),
});

export const gateFiles = script('gate-files', {
  run: './run.sh',
  ports: ['codehost'],
  consumes: { pr: value(PullRequestRef), headSha: value(z.string()), replay: value(GateReplay) },
  output: GateFiles,
  exitCodes: { passed: [0], failed: [] },
});
