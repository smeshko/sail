// Writes $STAGE_OUT/commits.txt: `git log --stat --format=fuller` of the base in $INPUT_BASE up to HEAD, run in the
// workspace. Prints the Commits, the number of commits, as JSON. The base must be a sha, so no value reaches git as an option.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const base = readFileSync(process.env.INPUT_BASE, 'utf8').trim();
if (!/^[0-9a-f]{7,64}$/.test(base)) throw new Error(`the base is no commit sha: ${JSON.stringify(base)}`);

function git(...args) {
  const result = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} exited ${result.status}: ${result.stderr.trim()}`);
  return result.stdout;
}

// Wide enough for any path: by default `--stat` cuts names to 80 columns, and a reviewer with no shell can't recover them.
const log = git('log', '--no-color', '--stat=1000,900', '--stat-graph-width=20', '--format=fuller', `${base}..HEAD`);
const count = Number.parseInt(git('rev-list', '--count', `${base}..HEAD`).trim(), 10);
writeFileSync(join(process.env.STAGE_OUT, 'commits.txt'), log);
console.log(JSON.stringify({ commits: count }));
