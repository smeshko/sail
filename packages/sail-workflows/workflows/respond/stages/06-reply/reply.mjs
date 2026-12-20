// Comments on the pull request in $INPUT_PR how each ask in $INPUT_ANSWERS ended, with the marker that carries
// $INPUT_THROUGH, takes the label in $INPUT_LABEL off and puts $INPUT_REVIEWED on, or needs-human when an ask or
// anything in $INPUT_OPEN is left. A port call that fails is said on stderr, and the rest still runs.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { needsHuman } = await import(join(process.env.SAIL_PACKAGE, 'lib', 'repository.mjs'));
const read = (name) => readFileSync(process.env[name], 'utf8');
const pr = JSON.parse(read('INPUT_PR'));
const label = read('INPUT_LABEL').trim();
const reviewed = read('INPUT_REVIEWED').trim();
const headSha = read('INPUT_HEADSHA').trim();
// A string value is bound as plain text, and null as JSON's null.
const bound = read('INPUT_THROUGH').trim();
const through = bound === '' || bound === 'null' ? null : bound.startsWith('"') ? JSON.parse(bound) : bound;
const answers = JSON.parse(read('INPUT_ANSWERS'));
const open = JSON.parse(read('INPUT_OPEN'));

function port(args) {
  const result = spawnSync('sail', ['port', 'codehost', ...args], { encoding: 'utf8' });
  if (result.status !== 0) process.stderr.write(`sail port codehost ${args[0]}: ${result.stderr.trim()}\n`);
  return result.status === 0;
}

const left = answers.filter((each) => !each.resolved).length + open.length;
const next = left === 0 ? reviewed : needsHuman();
const line = (each) => {
  const where = each.file === '' ? '' : ` (\`${each.file}\`)`;
  const done = each.resolved ? `done${each.commit === null ? '' : ` in \`${each.commit.slice(0, 7)}\``}` : 'still open';
  return `- **${each.id}**${where} ${each.title}: ${done}. ${each.note}`;
};
const body = join(process.env.STAGE_OUT, 'reply.md');
writeFileSync(
  body,
  [
    '## sail respond',
    '',
    answers.length === 0
      ? 'Nothing new to answer since the last reply.'
      : `Answered ${answers.length} comment${answers.length === 1 ? '' : 's'} at \`${headSha.slice(0, 7)}\`:`,
    '',
    ...answers.map(line),
    ...(open.length === 0 ? [] : ['', 'Also open:', '', ...open.map((each) => `- ${each}`)]),
    '',
    left === 0
      ? `Nothing is left open: \`${label}\` is off and \`${reviewed}\` is on. Put \`${label}\` back after new comments to answer them.`
      : `${left} thing${left === 1 ? ' is' : 's are'} left open, so this needs a person: \`${label}\` is off and \`${next}\` is on.`,
    '',
    ...(through === null ? [] : [`<!-- sail:respond through=${through} -->`, '']),
  ].join('\n'),
);
const replied = port(['comment', String(pr.number), '--body-file', body]);
port(['remove-label', String(pr.number), label]);
port(['add-label', String(pr.number), next]);
console.log(JSON.stringify({ replied, labelled: next }));
