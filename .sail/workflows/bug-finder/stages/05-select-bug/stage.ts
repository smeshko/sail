// select-bug: judges the kept candidates against the rubric and selects at most one. It reads the cited files and
// judges; it has no shell. The workflow enforces the rubric (`chosen`), whatever it selects.
import { agent, file, value } from 'sail';
import { reader } from 'sail-workflows/lib/permissions';
import { Checked, Selection } from '../../schemas';

export const selectBug = agent('select-bug', {
  prompt: './prompt.md',
  consumes: { candidates: value(Checked.shape.kept), openTickets: file('open-tickets.md') },
  output: Selection,
  conventions: ['AGENTS.md', 'CONTEXT.md'],
  model: 'deep',
  permissions: reader,
  budget: { maxTurns: 60, maxUsd: 2, maxMinutes: 20 },
});
