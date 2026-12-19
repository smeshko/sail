// check-class: reads the areas for one class of the cookbook and reports the candidates it can point at: at most five,
// each with a file, a line and how it is reached. It changes nothing and has no shell: the `reader` profile.
import { agent, value, z } from 'sail';
import { reader } from 'sail-workflows/lib/permissions';
import { Checked, VulnerabilityClass } from '../../schemas';

export const checkClass = agent('check-class', {
  prompt: './prompt.md',
  consumes: { klass: value(VulnerabilityClass), areas: value(z.array(z.string())) },
  output: Checked,
  conventions: ['AGENTS.md', 'CONTEXT.md'],
  model: 'deep',
  permissions: reader,
  budget: { maxTurns: 60, maxUsd: 2, maxMinutes: 30 },
});
