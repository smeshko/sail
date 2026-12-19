// build: writes a failing test and the smallest fix of the first cause the scout named, commits both, and writes the pull
// request's body. It works from the scout's causes and the brief, with no plan. The ship criteria's limits are in its
// prompt, and the `ship-criteria` and `proving-test` stages check them after it.
import { agent, file, value, z } from 'sail';
import { Repository } from '../../../../lib/builder';
import { builder } from '../../../../lib/permissions';
import { Validation } from '../../../../stages/validate/stage';
import { Cause } from '../../cause';

export const Built = z.object({
  /** The pull request's title. */
  title: z.string().max(120),
  notes: z.string().max(1200),
});

export const build = agent('build', {
  prompt: './prompt.md',
  consumes: {
    brief: file('brief.md'),
    ticketKey: value(z.string()),
    causes: value(z.array(Cause)),
    feedback: value(Validation).optional(),
    /** A repository that is not sail: its gate, conventions file and tracker, which the prompt names. */
    repository: value(Repository).optional(),
    /** The base branch, when it is not `staging`, which the prompt names. */
    baseBranch: value(z.string()).optional(),
  },
  // The pull request's body: a pass that submits without it gets a corrective try.
  produces: { 'pr-body.md': 'file' },
  output: Built,
  conventions: ['AGENTS.md', 'CONTEXT.md'],
  model: 'default',
  permissions: builder,
  budget: { maxTurns: 120, maxUsd: 6, maxMinutes: 45 },
});
