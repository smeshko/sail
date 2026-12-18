// write: makes the prose change a chore ticket asks for, in Markdown files outside `.sail/`, `src/`, `test/`, `types/`,
// `schemas/` and `.github/`, with no plan: it works from the brief. It commits, and writes the pull request's body. A
// ticket that needs any other file ends it blocked.
import { agent, file, value, z } from 'sail';
import { Repository } from '../../../../lib/builder';
import { builder } from '../../../../lib/permissions';
import { Validation } from '../../../../stages/validate/stage';

export const Written = z.object({
  /** The pull request's title. */
  title: z.string().max(120),
  notes: z.string().max(1200),
});

export const write = agent('write', {
  prompt: './prompt.md',
  consumes: {
    brief: file('brief.md'),
    ticketKey: value(z.string()),
    feedback: value(Validation).optional(),
    /** A repository that is not sail: its gate, conventions file and tracker, which the prompt names. */
    repository: value(Repository).optional(),
    /** The base branch, when it is not `staging`, which the prompt names. */
    baseBranch: value(z.string()).optional(),
  },
  // The pull request's body: a pass that submits without it gets a corrective try.
  produces: { 'pr-body.md': 'file' },
  output: Written,
  conventions: ['AGENTS.md', 'CONTEXT.md'],
  model: 'default',
  // A prompt or a template is a `.md` that changes behaviour, so `.sail/` is out; so is every folder packages/sail-workflows/lib/prose.mjs excludes.
  permissions: {
    ...builder,
    write: [
      '**/*.md',
      '!.sail/**',
      '!packages/sail-workflows/**',
      '!src/**',
      '!test/**',
      '!types/**',
      '!schemas/**',
      '!.github/**',
      '$STAGE_OUT/**',
    ],
  },
  budget: { maxTurns: 80, maxUsd: 3, maxMinutes: 30 },
});
