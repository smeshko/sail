// reviewer(): one of review's five reviewers, each a stage of its own with its own prompt: what every one of them reads,
// may run and may spend, and each names the model alias it runs on and, where the alias costs more, its dollar cap. A reviewer reads the change as
// files (the brief, the requirements, the pull request's patch and its commit log) and runs no command, so all five run beside each other. A reviewer may name its own conventions, which replace the config's list; the others take it.
import { agent, file, value } from 'sail';
import { Repository } from '../builder';
import { reader } from '../permissions';
import { Reviewed } from './schemas';

export function reviewer<const N extends string>(
  name: N,
  model: string,
  options: { maxUsd?: number; conventions?: readonly string[] } = {},
) {
  const { maxUsd = 3, conventions } = options;
  return agent(name, {
    prompt: './prompt.md',
    consumes: {
      brief: file('brief.md'),
      requirements: file('requirements.md'),
      diff: file('diff.patch'),
      commits: file('commits.txt'),
      /** A repository that is not sail: its gate, conventions file and tracker, which the prompt names. */
      repository: value(Repository).optional(),
    },
    output: Reviewed,
    model,
    permissions: reader,
    budget: { maxTurns: 80, maxUsd, maxMinutes: 45 },
    ...(conventions === undefined ? {} : { conventions }),
  });
}
