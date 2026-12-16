// decide: reads the two agent checks and the Jev ranking (none of them when the rulings stage skipped the checks) and writes the grooming report, and chooses what to do to the ticket from a fixed set:
// merge it with other tickets, cancel it, mark a duplicate, set its labels, split it into slices, relate or block another ticket, or edit its
// title or description; names the ticket route (`route`) only when Jev's answer in `routes` isn't clear; and lists the open questions it confirmed (at most two; it settles the rest as assumptions in the report). The workflow limits what it applies; the stage only
// chooses. Afterwards, in the same session, it may propose one entry for the `groom` memory (`memory.md`), which the workflow commits on the standing memory pull request.
import { agent, doc, file, hasSections, noPlaceholders, value } from 'sail';
import { readonly } from '../../../../lib/permissions';
import { Decision, Findings, TicketRouted } from '../../schemas';

export const decide = agent('decide', {
  prompt: './prompt.md',
  consumes: {
    brief: file('brief.md'),
    others: file('others.md'),
    findings: value(Findings),
    routes: value(TicketRouted),
  },
  produces: {
    'report.md': doc('./templates/report.md', [
      hasSections('Worth', 'Merges', 'Duplicates', 'Staleness', 'Labels', 'Assumptions'),
      noPlaceholders(),
    ]),
  },
  output: Decision,
  model: 'frontier',
  memory: 'groom',
  // Off until ADW-662: it reads nothing from the prompt cache, so each one costs $0.80 to $1.25.
  // memoryPrompt: './memory.md',
  permissions: readonly,
  budget: { maxTurns: 40, maxUsd: 4, maxMinutes: 20 },
});
