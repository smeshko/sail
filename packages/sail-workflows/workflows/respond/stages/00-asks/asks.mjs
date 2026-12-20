// Reads the pull request in $INPUT_PR through `sail port codehost get-pull-request` and prints its asks: each comment,
// review comment and review summary made after the cutoff the last reply recorded, that sail did not write and, when
// $INPUT_PEOPLE names logins, that one of them wrote. Exits 1 when there is none.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cutoff, fromSail, toAsks } from './asks-lib.mjs';

const read = (name) => readFileSync(process.env[name], 'utf8');
const pr = JSON.parse(read('INPUT_PR'));
const people = JSON.parse(read('INPUT_PEOPLE'));

const result = spawnSync('sail', ['port', 'codehost', 'get-pull-request', String(pr.number)], { encoding: 'utf8' });
if (result.status !== 0) {
  process.stderr.write(`sail port codehost get-pull-request: ${result.stderr.trim()}\n`);
  process.exit(2);
}
const details = JSON.parse(result.stdout.trim().split('\n').at(-1));
const after = cutoff(details.comments.filter((comment) => fromSail(comment.body)));
const answer = toAsks(details, after, people);
process.stderr.write(
  `${answer.findings.length} ask(s) after ${after ?? 'the start'}${answer.skipped.length > 0 ? `; skipped from ${answer.skipped.join(', ')}` : ''}\n`,
);
console.log(JSON.stringify(answer));
process.exit(answer.findings.length === 0 ? 1 : 0);
