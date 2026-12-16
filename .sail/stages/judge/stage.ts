// judge: reads the findings of validation, the leak check and the five
// reviewers alongside Jev's triage, deciding what it leaves open or overruling a clear decision. It names the reviews
// too thin to trust, which stop the merge. It loads the entries of the `review` memory that match the pull request's diff and its other bindings, and afterwards, in the same session, may propose one entry for it (`memory.md`): the review workflow commits that on the standing memory pull request. It reads the demonstration as evidence and may raise a criterion it didn't show. It answers each criterion the criteria stage picked, by id. The workflow routes on its verdicts.
import { agent, file, value } from 'sail';
import { reader } from '../../lib/permissions';
import { Evidence, Findings, Judgement, PickedCriteria, Triaged } from '../../lib/review/schemas';

export const judge = agent('judge', {
  prompt: './prompt.md',
  consumes: {
    brief: file('brief.md'),
    requirements: file('requirements.md'),
    diff: file('diff.patch'),
    findings: value(Findings),
    evidence: value(Evidence),
    triage: value(Triaged),
    criteria: value(PickedCriteria),
  },
  output: Judgement,
  model: 'frontier',
  memory: 'review',
  // Off until ADW-662: it reads nothing from the prompt cache, so each one costs $0.80 to $1.25.
  // memoryPrompt: './memory.md',
  // The product's rules are in `.sail/product-vision.md`: a finding that contradicts one is real.
  conventions: ['AGENTS.md', '.sail/product-vision.md'],
  permissions: reader,
  // The cap stops a session gone wrong: a large pull request's judgment spent $6 while working (ADW-533).
  budget: { maxTurns: 60, maxUsd: 15, maxMinutes: 60 },
});
