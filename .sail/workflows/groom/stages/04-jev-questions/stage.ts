// jev-questions: asks Jev whether a planner could plan the ticket with no question for a person, before the questions
// agent runs. Its output says whether Jev's answer would settle the check; the workflow skips the agent on it only when
// its setting is on.
import { file, script, value, z } from 'sail';
import { JevFirst } from '../../schemas';

export const jevQuestions = script('jev-questions', {
  run: './run.sh',
  ports: ['jev'],
  consumes: { ticket: file('ticket.json'), thresholds: value(z.object({ none: z.number() })) },
  output: JevFirst,
  exitCodes: { passed: [0], failed: [] },
});
