// The check of a workflow's declared `conventions` (ADW-694): each is a well-formed path to a regular file inside the
// repository the run starts from, so a call naming it never meets a missing file after earlier stages spent money.
import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { conventionProblems } from '../kinds/agent';
import type { Workflow } from '../sdk/workflow';
import { isWithin } from './agent-prompt';

/**
 * Every way `workflow`'s declared `conventions` break the shape rule a step's list follows, or name a file that is not a
 * regular file inside `root`, as `readConventions` would refuse it. Each line starts `workflow '<name>' declares`.
 */
export function declaredConventionsProblems(root: string, workflow: Pick<Workflow, 'name' | 'conventions'>): string[] {
  const declared = workflow.conventions;
  if (declared === undefined) return [];
  const head = `workflow '${workflow.name}' declares`;
  const shape = conventionProblems(declared).map((problem) => `${head} ${problem}`);
  if (shape.length > 0 || !Array.isArray(declared)) return shape;
  const found: string[] = [];
  for (const name of declared) {
    const problem = (why: string) => found.push(`${head} convention ${name}, ${why}`);
    try {
      const stat = statSync(resolve(root, name), { throwIfNoEntry: false });
      if (stat === undefined) problem("which doesn't exist");
      else if (!stat.isFile()) problem('which is not a regular file');
      else if (!isWithin(realpathSync(root), realpathSync(resolve(root, name))))
        problem('which is outside the repository');
    } catch {
      problem("which can't be read");
    }
  }
  return found;
}
