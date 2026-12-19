// reach: judges, for each advisory of each fix, whether sail reaches the vulnerable code, with the paths as evidence,
// and says whether it traced the code (an untraced unreachable verdict counts as reachable) or the flaw needs a platform
// sail doesn't run on.
// It reads the repository and `node_modules` and changes no file.
import { agent, value } from 'sail';
import { readonly } from 'sail-workflows/lib/permissions';
import { Fixes, Reach } from '../../schemas';

export const reach = agent('reach', {
  prompt: './prompt.md',
  consumes: { fixes: value(Fixes) },
  output: Reach,
  model: 'default',
  conventions: ['AGENTS.md'],
  permissions: readonly,
  budget: { maxTurns: 60, maxUsd: 2, maxMinutes: 30 },
});
