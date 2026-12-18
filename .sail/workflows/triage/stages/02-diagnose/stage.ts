// diagnose: reads the trail of an item left at `needs-human` and names one cause, quoting its evidence from the trail,
// and one next step for a person. It reads the workspace's code when a failure points there and changes no file. Whether
// the item is requeued is code's decision, in `act`.
import { agent, file, value } from 'sail';
import { reader } from 'sail-workflows/lib/permissions';
import { Diagnosis, Item } from '../../schemas';

export const diagnose = agent('diagnose', {
  prompt: './prompt.md',
  consumes: { trail: file('trail.md'), item: value(Item) },
  output: Diagnosis,
  model: 'deep',
  conventions: ['AGENTS.md', 'CONTEXT.md'],
  permissions: reader,
  budget: { maxTurns: 40, maxUsd: 5, maxMinutes: 20 },
});
