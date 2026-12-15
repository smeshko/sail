// jev-settled: records, for the worth and questions checks, what Jev answered, whether it would have settled the check
// and whether the agent agreed, after the judge has run. It asks nothing; its output is the measurement a person reads
// from the journal before switching the setting on.
import { script, value, z } from 'sail';
import { Settled, SettledQuestionsInput, SettledWorthInput } from '../../schemas';

export const jevSettled = script('jev-settled', {
  run: './run.sh',
  consumes: {
    settle: value(z.boolean()),
    worth: value(SettledWorthInput),
    questions: value(SettledQuestionsInput.nullable()),
    confirmed: value(z.number()),
  },
  output: Settled,
  exitCodes: { passed: [0], failed: [] },
});
