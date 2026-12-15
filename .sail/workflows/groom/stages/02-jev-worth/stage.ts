// jev-worth: asks Jev whether the ticket earns its place and is not already done, before the worth agent runs. Its
// output says whether Jev's answers would settle the check; the workflow skips the agent on it only when its setting is on.
import { file, script, value, z } from 'sail';
import { JevFirst } from '../../schemas';

export const jevWorth = script('jev-worth', {
  run: './run.sh',
  ports: ['jev'],
  consumes: { ticket: file('ticket.json'), thresholds: value(z.object({ keep: z.number(), stale: z.number() })) },
  output: JevFirst,
  exitCodes: { passed: [0], failed: [] },
});
