// Posts triage's comment on the item in $INPUT_ITEM with `sail port <port> comment`, then, when decide() allows it,
// requeues: add-label for the designation label, remove-label for needs-human and, for a ticket not yet unstarted,
// update --state unstarted. A comment that fails exits 1 with nothing else done; a requeue call that fails is said on
// stderr and the item is reported as not requeued.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { commentBody, decide, NEEDS_HUMAN } from '../../triage.mjs';

const item = JSON.parse(readFileSync(process.env.INPUT_ITEM, 'utf8'));
const diagnosis = JSON.parse(readFileSync(process.env.INPUT_DIAGNOSIS, 'utf8'));
const trail = readFileSync(process.env.INPUT_TRAIL, 'utf8');

const portName = item.kind === 'ticket' ? 'ticket-source' : 'codehost';
/** Runs `sail port <port> …`: whether it succeeded, saying why on stderr when it didn't. */
function port(args) {
  const result = spawnSync('sail', ['port', portName, ...args], { encoding: 'utf8' });
  if (result.status !== 0) process.stderr.write(`sail port ${portName} ${args[0]}: ${result.stderr.trim()}\n`);
  return result.status === 0;
}

const decision = decide({ item, diagnosis, trail });
const body = join(process.env.STAGE_OUT, 'triage.md');
writeFileSync(body, commentBody({ item, diagnosis, decision }));

if (!port(['comment', item.ref, '--body-file', body])) {
  console.log(JSON.stringify({ commented: false, requeued: false, why: 'the comment could not be posted' }));
  process.exit(1);
}
let requeued = false;
if (decision.requeue) {
  const steps = [
    port(['add-label', item.ref, item.label]),
    port(['remove-label', item.ref, NEEDS_HUMAN]),
    item.kind !== 'ticket' || item.stateType === 'unstarted' || port(['update', item.ref, '--state', 'unstarted']),
  ];
  requeued = steps.every(Boolean);
}
console.log(JSON.stringify({ commented: true, requeued, why: decision.why }));
