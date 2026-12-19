// Comments on the pull request in $INPUT_PR that it is reviewed at $INPUT_HEADSHA, takes the designation label in
// $INPUT_LABEL off and puts the label in $INPUT_REVIEWED on. A port call that fails is said on stderr, and the rest still
// runs: each is worth doing alone.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (name) => readFileSync(process.env[name], 'utf8');
const pr = JSON.parse(read('INPUT_PR'));
const label = read('INPUT_LABEL').trim();
const reviewed = read('INPUT_REVIEWED').trim();
const headSha = read('INPUT_HEADSHA').trim();

/** Runs `sail port codehost …`: whether it succeeded, saying why on stderr when it didn't. */
function port(args) {
  const result = spawnSync('sail', ['port', 'codehost', ...args], { encoding: 'utf8' });
  if (result.status !== 0) process.stderr.write(`sail port codehost ${args[0]}: ${result.stderr.trim()}\n`);
  return result.status === 0;
}

const body = join(process.env.STAGE_OUT, 'reviewed.md');
writeFileSync(
  body,
  [
    '## sail review',
    '',
    `Reviewed at \`${headSha.slice(0, 7)}\`, with nothing left open. A person merges this pull request: its \`${label}\` label is off and \`${reviewed}\` is on. Put \`${label}\` back to review it again.`,
    '',
  ].join('\n'),
);
port(['comment', String(pr.number), '--body-file', body]);
const unlabelled = port(['remove-label', String(pr.number), label]);
const labelled = port(['add-label', String(pr.number), reviewed]);
console.log(JSON.stringify({ labelled: unlabelled && labelled }));
