// commits: the commit log of the pull request, `base..HEAD`, written for every reviewer to read: none has a shell, so
// none can run `git log`. Each commit's sha, author, full message and changed files.
import { script, value, z } from 'sail';

export const Commits = z.object({ commits: z.number().int() });

export const commits = script('commits', {
  run: './run.sh',
  consumes: { base: value(z.string()) },
  produces: { 'commits.txt': 'file' },
  output: Commits,
  exitCodes: { passed: [0], failed: [] },
});
