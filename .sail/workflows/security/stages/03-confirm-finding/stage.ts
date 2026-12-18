// confirm-finding: a second agent tries to refute one candidate by reading the code path from its entry point. Only a
// candidate it confirms is filed. It changes nothing and has no shell: the `reader` profile.
import { agent, value } from 'sail';
import { reader } from 'sail-workflows/lib/permissions';
import { Candidate, Confirmation, VulnerabilityClass } from '../../schemas';

export const confirmFinding = agent('confirm-finding', {
  prompt: './prompt.md',
  consumes: { candidate: value(Candidate), klass: value(VulnerabilityClass) },
  output: Confirmation,
  conventions: ['AGENTS.md', 'CONTEXT.md'],
  model: 'frontier',
  permissions: reader,
  budget: { maxTurns: 40, maxUsd: 2, maxMinutes: 20 },
});
