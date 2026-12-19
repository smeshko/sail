// check-fix: reviews the fixes made since the review began: is each finding they target resolved, and did they break
// anything? It runs beside validation, and judges nothing: the workflow decides whether another fix pass runs.
import { agent, untrusted, value, z } from 'sail';
import { Repository } from '../../lib/builder';
import { readonly } from '../../lib/permissions';
import { Findings, FixAsked, FixChecked, Fixed } from '../../lib/review/schemas';

export const checkFix = agent('check-fix', {
  prompt: './prompt.md',
  // jev: what Jev answered about each finding before this agent was called, a hint where to look.
  consumes: {
    findings: value(Findings),
    fixed: value(Fixed),
    since: value(z.string()),
    jev: value(FixAsked),
    // The description as the host holds it, when a finding it checks is about it.
    description: value(untrusted()).optional(),
    /** A repository that is not sail: its gate, conventions file and tracker, which the prompt names. */
    repository: value(Repository).optional(),
  },
  output: FixChecked,
  model: 'default',
  permissions: readonly,
  budget: { maxTurns: 60, maxUsd: 3, maxMinutes: 30 },
});
