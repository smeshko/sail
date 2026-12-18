// Comments on the pull request in $INPUT_PR which files are not prose, takes the label in $INPUT_FROM off and puts the
// one in $INPUT_TO on. A port call that fails is said on stderr, and the rest still runs: each is worth doing alone. The
// step then exits 1, so the run does not end completed with the pull request under no review: an unreachable host
// suspends it to try again, and any other failure fails it.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (name) => readFileSync(process.env[name], 'utf8');
const pr = JSON.parse(read('INPUT_PR'));
const from = read('INPUT_FROM').trim();
const to = read('INPUT_TO').trim();
const outside = JSON.parse(read('INPUT_OUTSIDE'));
// Set only when the caller gave a reason of its own.
const why = process.env.INPUT_WHY === undefined ? undefined : read('INPUT_WHY').trim();

/** Runs `sail port codehost …`: whether it succeeded, saying why on stderr when it didn't. */
function port(args) {
  const result = spawnSync('sail', ['port', 'codehost', ...args], { encoding: 'utf8' });
  if (result.status !== 0) process.stderr.write(`sail port codehost ${args[0]}: ${result.stderr.trim()}\n`);
  return result.status === 0;
}

const body = join(process.env.STAGE_OUT, 'reroute.md');
writeFileSync(
  body,
  [
    '## sail review',
    '',
    why ??
      `The light review is for prose alone, and this pull request changes files that are not prose: ${outside.map((path) => `\`${path}\``).join(', ')}.`,
    '',
    `The full review takes it: its \`${from}\` label is off and \`${to}\` is on.`,
    '',
  ].join('\n'),
);
const commented = port(['comment', String(pr.number), '--body-file', body]);
const unlabelled = port(['remove-label', String(pr.number), from]);
const labelled = port(['add-label', String(pr.number), to]);
const rerouted = commented && unlabelled && labelled;
console.log(JSON.stringify({ rerouted }));
if (!rerouted) process.exit(1);
