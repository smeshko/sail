// find-bugs: reads the files the focus names, and what they call, and returns the bugs it can show: zero to three
// candidates, each with its `file:line` evidence and a trigger. It changes nothing: it may run a test or a script to
// confirm a bug, under the `readonly` profile's write and deny rules with only the
// commands below: no interpreter, and no `git update-ref` or `git branch`.
import { agent, file, value } from 'sail';
import { readonly } from 'sail-workflows/lib/permissions';
import { Candidates } from '../../schemas';
import { Focus } from '../02-focus/stage';

/** What find-bugs may run: tests and read-only git. An allowlist, since a denylist of interpreters is open-ended. */
export const findBugsPermissions = {
  ...readonly,
  commands: ['bun run test *', 'bun test *', 'git log *', 'git diff *', 'git show *'],
};

export const findBugs = agent('find-bugs', {
  prompt: './prompt.md',
  consumes: { focus: value(Focus), openTickets: file('open-tickets.md') },
  output: Candidates,
  conventions: ['AGENTS.md', 'CONTEXT.md'],
  model: 'deep',
  permissions: findBugsPermissions,
  budget: { maxTurns: 120, maxUsd: 5, maxMinutes: 40 },
});
