// resolve-conflicts: finishes the merge of the base that sync-base left conflicted, keeping what the pull request does
// and what the base changed, then commits it. Validation runs after it.
import { agent, file, value, z } from 'sail';
import { Repository } from '../../lib/builder';
import { builder } from '../../lib/permissions';
import { Synced } from '../sync-base/stage';

export const Resolved = z.object({
  /** The merge commit, or null when the agent left the merge unfinished. */
  commit: z.string().nullable(),
  /** How each conflict was resolved, or why one couldn't be. */
  note: z.string(),
});

export const resolveConflicts = agent('resolve-conflicts', {
  prompt: './prompt.md',
  consumes: {
    requirements: file('requirements.md'),
    synced: value(Synced),
    /** A repository that is not sail: its gate, conventions file and tracker, which the prompt names. */
    repository: value(Repository).optional(),
  },
  output: Resolved,
  // It writes code and a merge commit, which carry the vocabulary.
  conventions: ['AGENTS.md', 'CONTEXT.md'],
  model: 'deep',
  permissions: builder,
  budget: { maxTurns: 80, maxUsd: 4, maxMinutes: 90 },
});
