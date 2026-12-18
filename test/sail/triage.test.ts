// The triage workflow's library: what it decides without a model. Plain objects and a temp folder of summary.json files.
import { expect, test } from 'bun:test';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withTempRepo } from '../helpers/temp-repo';

// biome-ignore lint/suspicious/noExplicitAny: the library is plain JavaScript, with no declarations
type Fn = (...args: any[]) => any;
const {
  CAUSES,
  commentBody,
  decide,
  designationLabels,
  LABELS,
  marker,
  markers,
  oldestFirst,
  readRuns,
  requeueAllowed,
  requeuedBefore,
  runsFolder,
  runsOf,
  sourceNames,
  untriaged,
} = (await import(join(import.meta.dir, '../../packages/sail-workflows/workflows/triage/triage.mjs'))) as {
  CAUSES: string[];
  LABELS: Record<string, string | null>;
  commentBody: Fn;
  decide: Fn;
  designationLabels: Fn;
  marker: Fn;
  markers: Fn;
  oldestFirst: Fn;
  readRuns: Fn;
  requeueAllowed: Fn;
  requeuedBefore: Fn;
  runsFolder: Fn;
  runsOf: Fn;
  sourceNames: Fn;
  untriaged: Fn;
};

const ULID_A = '01M0000000000000000000000A';
const ULID_B = '01M0000000000000000000000B';
const ULID_C = '01M0000000000000000000000C';

const run = (id: string, status: string, stopReason?: string, extra: object = {}) => ({
  runId: id,
  workflow: 'factory',
  source: { kind: 'ticket', ticketKey: 'FAKE-7' },
  status,
  stopReason,
  calls: [],
  ...extra,
});
const last = (status: string, stopReason: string | null, workflow = 'factory') => ({
  runId: `FAKE-7-${ULID_A}`,
  workflow,
  status,
  stopReason,
});
const item = (over: object = {}) => ({
  kind: 'ticket',
  ref: 'FAKE-7',
  title: 'T',
  url: 'u',
  stateType: 'started',
  lastRun: last('failed', 'stage_error'),
  label: 'factory',
  requeueAllowed: true,
  requeuedBefore: false,
  ...over,
});
const diagnosis = (cause: string, quote = 'the provider answered 529') => ({
  cause,
  evidence: [{ quote, from: 'run FAKE-7, implement#1' }],
  nextStep: 'Run it again.',
});
const TRAIL = 'implement#1 error: the provider answered 529 overloaded';

test('markers() reads back what marker() wrote, and ignores a lookalike with an unknown cause', () => {
  const written = marker({ run: `FAKE-7-${ULID_A}`, cause: 'transient', requeued: true });
  expect(written).toBe(`<!-- sail:triage run=FAKE-7-${ULID_A} cause=transient requeued=true -->`);
  const lookalike = '<!-- sail:triage run=x cause=nonsense requeued=true -->';
  expect(markers([{ body: `text\n${written}` }, { body: lookalike }, { body: 'none' }])).toEqual([
    { run: `FAKE-7-${ULID_A}`, cause: 'transient', requeued: true },
  ]);
  expect(markers([{ body: marker({ run: null, cause: 'code', requeued: false }) }])).toEqual([
    { run: 'none', cause: 'code', requeued: false },
  ]);
});

test('requeueAllowed() is true only for a failed run that did not end workflow_failed or stopped', () => {
  expect(requeueAllowed(last('failed', 'stage_error'))).toBe(true);
  expect(requeueAllowed(last('failed', 'budget_exceeded'))).toBe(true);
  expect(requeueAllowed(last('failed', 'workflow_failed'))).toBe(false);
  expect(requeueAllowed(last('failed', 'stopped'))).toBe(false);
  expect(requeueAllowed(last('suspended', 'interrupted'))).toBe(false);
  expect(requeueAllowed(last('completed', null))).toBe(false);
  expect(requeueAllowed(null)).toBe(false);
});

test('untriaged() is true with no marker, false when a marker names the last run, true again after a later run', () => {
  const comments = [{ body: marker({ run: `FAKE-7-${ULID_A}`, cause: 'code', requeued: false }) }];
  expect(untriaged({ comments: [], lastRun: { runId: `FAKE-7-${ULID_A}` } })).toBe(true);
  expect(untriaged({ comments, lastRun: { runId: `FAKE-7-${ULID_A}` } })).toBe(false);
  expect(untriaged({ comments, lastRun: { runId: `FAKE-7-${ULID_B}` } })).toBe(true);
  expect(
    untriaged({ comments: [{ body: marker({ run: null, cause: 'ticket', requeued: false }) }], lastRun: null }),
  ).toBe(false);
  expect(untriaged({ comments: [], lastRun: null })).toBe(true);
});

test('oldestFirst() orders by the last run ULID, items without a run last', () => {
  const at = (ref: string, ulid: string | null, kind = 'ticket') =>
    item({ ref, kind, lastRun: ulid === null ? null : { ...last('failed', 'x'), runId: `${ref}-${ulid}` } });
  const sorted = oldestFirst([
    at('FAKE-9', null),
    at('FAKE-3', ULID_C),
    at('12', null, 'pr'),
    at('FAKE-1', ULID_A),
    at('2', ULID_B, 'pr'),
    at('FAKE-4', null),
  ]).map((i: { ref: string }) => i.ref);
  expect(sorted).toEqual(['FAKE-1', '2', 'FAKE-3', 'FAKE-4', 'FAKE-9', '12']);
});

test('runsOf() finds runs by ticket key, pull request number and a run id a comment names, sorted, and never others', () => {
  const runs = [
    run(`FAKE-7-${ULID_B}`, 'failed', 'stage_error'),
    run(`FAKE-7-${ULID_A}`, 'failed', 'workflow_failed'),
    run(`FAKE-8-${ULID_C}`, 'failed', 'x', { source: { kind: 'ticket', ticketKey: 'FAKE-8' } }),
    run(`pr-12-${ULID_C}`, 'failed', 'x', { source: { kind: 'pr', number: 12 } }),
    run(`pr-120-${ULID_A}`, 'failed', 'x', { source: { kind: 'pr', number: 120 } }),
  ];
  expect(runsOf({ kind: 'ticket', ref: 'FAKE-7' }, runs, []).map((r: { runId: string }) => r.runId)).toEqual([
    `FAKE-7-${ULID_A}`,
    `FAKE-7-${ULID_B}`,
  ]);
  expect(runsOf({ kind: 'pr', ref: '12' }, runs, []).map((r: { runId: string }) => r.runId)).toEqual([
    `pr-12-${ULID_C}`,
  ]);
  const named = runsOf({ kind: 'ticket', ref: 'FAKE-9' }, runs, [{ body: `see sail run FAKE-8-${ULID_C} here` }]);
  expect(named.map((r: { runId: string }) => r.runId)).toEqual([`FAKE-8-${ULID_C}`]);
});

test('decide() requeues a transient failure whose run may be requeued, once, with a known label and a found quote', () => {
  const decision = decide({ item: item(), diagnosis: diagnosis('transient'), trail: TRAIL });
  expect(decision.requeue).toBe(true);
  expect(decision.evidence).toEqual([
    { quote: 'the provider answered 529', from: 'run FAKE-7, implement#1', found: true },
  ]);
});

test.each([
  ['code', {}, 'transient'],
  ['transient', { requeueAllowed: false, lastRun: last('failed', 'workflow_failed') }, 'handed it over on purpose'],
  ['transient', { requeueAllowed: false, lastRun: null }, 'no run could be read'],
  ['transient', { requeuedBefore: true }, 'already requeued once'],
  ['transient', { label: null }, 'designation label'],
])('decide() refuses a %s diagnosis on %j, and says why', (cause, over, why) => {
  const decision = decide({ item: item(over), diagnosis: diagnosis(cause), trail: TRAIL });
  expect(decision.requeue).toBe(false);
  if (cause === 'transient') expect(decision.why).toContain(why);
});

test('decide() does not requeue when no quote is found in the trail, and marks that quote', () => {
  const decision = decide({ item: item(), diagnosis: diagnosis('transient', 'something invented'), trail: TRAIL });
  expect(decision.requeue).toBe(false);
  expect(decision.why).toContain('no evidence quote');
  expect(decision.evidence[0].found).toBe(false);
});

test('commentBody() names the cause, each quote, the next step, and ends with the marker', () => {
  const decision = decide({ item: item(), diagnosis: diagnosis('transient', 'invented'), trail: TRAIL });
  const body = commentBody({ item: item(), diagnosis: diagnosis('transient', 'invented'), decision });
  expect(body).toContain('Cause: transient');
  expect(body).toContain('invented');
  expect(body).toContain('(not found in the trail)');
  expect(body).toContain('Run it again.');
  expect(body.trimEnd().endsWith(`<!-- sail:triage run=FAKE-7-${ULID_A} cause=transient requeued=false -->`)).toBe(
    true,
  );
  const requeued = decide({ item: item(), diagnosis: diagnosis('transient'), trail: TRAIL });
  const text = commentBody({ item: item(), diagnosis: diagnosis('transient'), decision: requeued });
  expect(text).toContain('a second stop will be commented instead');
  expect(text.trimEnd().endsWith('requeued=true -->')).toBe(true);
});

test("a builder's labels rename the designation labels a requeue puts back and the needs-human label the comments name", () => {
  expect(designationLabels()).toEqual(LABELS);
  const renamed = designationLabels({ factory: 'factory-app', groom: 'groom-app' });
  expect(renamed).toMatchObject({ factory: 'factory-app', review: 'factory-app', groom: 'groom-app', chore: 'chore' });
  expect(renamed.security).toBeNull();
  const requeued = decide({ item: item(), diagnosis: diagnosis('transient'), trail: TRAIL });
  const text = commentBody({
    item: item(),
    diagnosis: diagnosis('transient'),
    decision: requeued,
    needsHuman: 'needs-human-app',
  });
  expect(text).toContain('`needs-human-app` is off');
  expect(text).not.toContain('`needs-human`');
});

test('CAUSES lists the five causes, and LABELS names every workflow folder but triage', () => {
  expect(CAUSES).toEqual(['transient', 'code', 'review', 'workflow', 'ticket']);
  const folders = readdirSync(join(import.meta.dir, '../../.sail/workflows')).filter((name) => name !== 'triage');
  expect(Object.keys(LABELS).sort()).toEqual(folders.sort());
});

test('runsFolder() gives the runs folder for a run $SAIL_CONFIG and null for a checkout config', () => {
  expect(runsFolder('/r/.sail-runs/FAKE-7-X/definition/.sail/project.yaml')).toBe('/r/.sail-runs');
  expect(runsFolder('/r/.sail/project.yaml')).toBeNull();
  expect(runsFolder(undefined)).toBeNull();
});

test('readRuns() reads each summary.json, skipping triage runs and a file that cannot be parsed', async () => {
  await withTempRepo((repo) => {
    const write = (id: string, text: string) => {
      mkdirSync(join(repo.dir, id), { recursive: true });
      writeFileSync(join(repo.dir, id, 'summary.json'), text);
    };
    const summary = (id: string, workflow: string) =>
      JSON.stringify({
        schema: 'sail.summary.v1',
        runId: id,
        workflow,
        source: { kind: 'ticket', ticketKey: 'FAKE-7' },
        status: 'failed',
        stopReason: 'stage_error',
        calls: [{ key: 'implement#1', outcome: 'error' }],
      });
    write(`FAKE-7-${ULID_A}`, summary(`FAKE-7-${ULID_A}`, 'factory@12'));
    write(`tick-triage-${ULID_B}`, summary(`tick-triage-${ULID_B}`, 'triage@1'));
    write(`FAKE-7-${ULID_C}`, '{not json');
    mkdirSync(join(repo.dir, 'queue'));
    expect(readRuns(repo.dir)).toEqual([
      {
        runId: `FAKE-7-${ULID_A}`,
        workflow: 'factory',
        source: { kind: 'ticket', ticketKey: 'FAKE-7' },
        status: 'failed',
        stopReason: 'stage_error',
        message: null,
        calls: [{ key: 'implement#1', outcome: 'error' }],
      },
    ]);
  });
});

test('requeuedBefore() counts the last marker of each run, so a correcting requeued=false marker undoes a failed requeue', () => {
  const m = (run: string, requeued: boolean) => ({
    body: `<!-- sail:triage run=${run} cause=transient requeued=${requeued} -->`,
  });
  expect(requeuedBefore([])).toBe(false);
  expect(requeuedBefore([m('A', true)])).toBe(true);
  expect(requeuedBefore([m('A', true), m('A', false)])).toBe(false);
  expect(requeuedBefore([m('A', true), m('A', false), m('B', false)])).toBe(false);
  expect(requeuedBefore([m('A', true), m('B', false)])).toBe(true);
});

test('untriaged() is false when a marker names a run after the last one, as after `sail clean` removed it', () => {
  const comments = [{ body: marker({ run: `FAKE-7-${ULID_C}`, cause: 'code', requeued: false }) }];
  expect(untriaged({ comments, lastRun: { runId: `FAKE-7-${ULID_B}` } })).toBe(false);
});

test('sourceNames() holds only for a run whose source names the item, never one a comment names', () => {
  expect(sourceNames({ kind: 'ticket', ref: 'FAKE-7' }, run(`FAKE-7-${ULID_A}`, 'failed'))).toBe(true);
  expect(sourceNames({ kind: 'ticket', ref: 'FAKE-8' }, run(`FAKE-7-${ULID_A}`, 'failed'))).toBe(false);
  const prRun = run(`pr-12-${ULID_A}`, 'failed', 'stage_error', { source: { kind: 'pr', number: 12 } });
  expect(sourceNames({ kind: 'pr', ref: '12' }, prRun)).toBe(true);
  expect(sourceNames({ kind: 'ticket', ref: '12' }, prRun)).toBe(false);
});
