// judge: reads the findings of validation, the leak check and the five
// reviewers alongside Jev's triage, deciding what it leaves open or overruling a clear decision. It names the reviews
// too thin to trust, which stop the merge. It loads the entries of the `review` memory that match the pull request's diff and its other bindings. It reads the demonstration as evidence and may raise a criterion it didn't show. The workflow routes on its verdicts.
import { agent, file, value } from 'sail';
import { reader } from '../../lib/permissions';
import { Evidence, Findings, Judgement, Triaged } from '../../lib/review/schemas';

export const judge = agent('judge', {
  prompt: './prompt.md',
  consumes: {
    brief: file('brief.md'),
    requirements: file('requirements.md'),
    diff: file('diff.patch'),
    findings: value(Findings),
    evidence: value(Evidence),
    triage: value(Triaged),
  },
  output: Judgement,
  model: 'frontier',
  memory: 'review',
  permissions: reader,
  // The cap stops a session gone wrong: a large pull request's judgment spent $6 while working (ADW-533).
  budget: { maxTurns: 60, maxUsd: 15, maxMinutes: 60 },
});
