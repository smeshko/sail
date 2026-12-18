// scout: reads the ticket and the code and names the likely cause of the bug it reports, with the evidence. One cause when
// the evidence points to one, each candidate otherwise: the hotfix workflow counts them, since "one likely cause" is a ship
// criterion. It writes nothing. A bug it can find no cause for ends it blocked.
import { agent, file, z } from 'sail';
import { readonly } from 'sail-workflows/lib/permissions';
import { Cause } from '../../cause';

export const Scouted = z.object({
  /** One to five likely causes, most likely first. */
  causes: z.array(Cause).min(1).max(5),
});

export const scout = agent('scout', {
  prompt: './prompt.md',
  consumes: { brief: file('brief.md') },
  output: Scouted,
  conventions: ['AGENTS.md', 'CONTEXT.md'],
  model: 'default',
  permissions: readonly,
  budget: { maxTurns: 60, maxUsd: 3, maxMinutes: 20 },
});
