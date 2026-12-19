// Reads the item in $INPUT_ITEM again and, when `needs-human` is no longer on it, does nothing. Otherwise posts
// triage's comment on it with `sail port <port> comment`, then, when decide() allows it,
// requeues: add-label for the designation label, remove-label for needs-human and, for a ticket not yet unstarted,
// update --state unstarted. A comment that fails exits 1 with nothing else done. A requeue call that fails stops the
// requeue: what it changed is put back, so the item is at needs-human as before, a correcting comment says what failed
// with a `requeued=false` marker, and the stage exits 1.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { needsHuman } from '../../../../lib/repository.mjs';
import { commentBody, decide, requeueFailedBody } from '../../triage.mjs';

const NEEDS_HUMAN = needsHuman();

const item = JSON.parse(readFileSync(process.env.INPUT_ITEM, 'utf8'));
const diagnosis = JSON.parse(readFileSync(process.env.INPUT_DIAGNOSIS, 'utf8'));
const trail = readFileSync(process.env.INPUT_TRAIL, 'utf8');

const portName = item.kind === 'ticket' ? 'ticket-source' : 'codehost';
/** Runs `sail port <port> …`: null when it succeeded, else why it didn't, also said on stderr. */
function port(args) {
  const result = spawnSync('sail', ['port', portName, ...args], { encoding: 'utf8' });
  if (result.status === 0) return null;
  const why = `sail port ${portName} ${args[0]}: ${(result.stderr || `exit ${result.status ?? result.signal}`).trim()}`;
  process.stderr.write(`${why}\n`);
  return why;
}

// The item as it is now, not as pick read it before diagnose ran: a person may have taken it back in the meantime.
const read = spawnSync('sail', ['port', portName, item.kind === 'ticket' ? 'get' : 'get-pull-request', item.ref], {
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
if (read.status !== 0) {
  process.stderr.write(`sail port ${portName} get ${item.ref}: ${(read.stderr || `exit ${read.status}`).trim()}\n`);
  console.log(JSON.stringify({ commented: false, requeued: false, why: 'the item could not be read' }));
  process.exit(1);
}
const now = JSON.parse(read.stdout.trim().split('\n').at(-1));
if (!(now.labels ?? []).includes(NEEDS_HUMAN)) {
  console.log(JSON.stringify({ commented: false, requeued: false, why: `${NEEDS_HUMAN} is no longer on it` }));
  process.exit(0);
}
if (item.kind === 'ticket') item.stateType = now.state?.type ?? item.stateType;

const decision = decide({ item, diagnosis, trail });
const body = join(process.env.STAGE_OUT, 'triage.md');
writeFileSync(body, commentBody({ item, diagnosis, decision, needsHuman: NEEDS_HUMAN }));

if (port(['comment', item.ref, '--body-file', body]) !== null) {
  console.log(JSON.stringify({ commented: false, requeued: false, why: 'the comment could not be posted' }));
  process.exit(1);
}
if (!decision.requeue) {
  console.log(JSON.stringify({ commented: true, requeued: false, why: decision.why }));
  process.exit(0);
}

// Each step with the call that undoes it; a step that fails undoes those before it, last first.
const steps = [
  { args: ['add-label', item.ref, item.label], undo: ['remove-label', item.ref, item.label] },
  { args: ['remove-label', item.ref, NEEDS_HUMAN], undo: ['add-label', item.ref, NEEDS_HUMAN] },
];
if (item.kind === 'ticket' && item.stateType !== 'unstarted')
  steps.push({ args: ['update', item.ref, '--state', 'unstarted'], undo: null });
const done = [];
for (const step of steps) {
  const failed = port(step.args);
  if (failed === null) {
    done.push(step);
    continue;
  }
  for (const undone of done.reverse()) if (undone.undo) port(undone.undo);
  const correction = join(mkdtempSync(join(tmpdir(), 'triage-')), 'requeue-failed.md');
  writeFileSync(correction, requeueFailedBody({ item, diagnosis, failed, needsHuman: NEEDS_HUMAN }));
  port(['comment', item.ref, '--body-file', correction]);
  console.log(JSON.stringify({ commented: true, requeued: false, why: `the requeue failed: ${failed}` }));
  process.exit(1);
}
console.log(JSON.stringify({ commented: true, requeued: true, why: decision.why }));
