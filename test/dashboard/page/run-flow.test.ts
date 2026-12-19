// The run flow model (ADW-675): phase columns, nodes with consumed and produced chips, and the stop node, over the
// recorded PR 404 run, the golden run and hand-built events for the branches they lack.

import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { callDirOf, commitsLabel, commitsOf, flowOf } from '../../../src/dashboard/page/run-flow';
import { applyEvent, emptyRun, foldRun } from '../../../src/dashboard/page/run-model';
import { readEvents } from '../../../src/events/consumers/ndjson';
import { GOLDEN_RUN, PR_404_RUN } from '../../helpers/dashboard';

const nodeOf = (flow: ReturnType<typeof flowOf>, key: string) =>
  flow.columns.flatMap((column) => column.nodes).find((node) => node.key === key);

const pr404 = () => flowOf(foldRun(readEvents(PR_404_RUN)));
const golden = () => flowOf(foldRun(readEvents(GOLDEN_RUN)));

test('a call directory is read from the front of a run path and not from a workflow value', () => {
  expect(callDirOf('01-spec/call-1/out/spec.md')).toBe('01-spec/call-1');
  expect(callDirOf('05-publish/call-1/steps/1-describe/result.json#/output/title')).toBe('05-publish/call-1');
  expect(callDirOf('workflow')).toBeUndefined();
});

test('PR 404: requirements#1 produces requirements.md, read by demonstrate#1 and fix#1', () => {
  const produced = nodeOf(pr404(), 'requirements#1')?.produced;
  const chip = produced?.find((each) => each.label === 'requirements.md');
  expect(chip?.dir).toBe('out');
  expect(chip?.open).toEqual({ name: 'requirements.md', path: '01-requirements/call-1/out/requirements.md' });
  expect(chip?.readers).toContain('demonstrate#1');
  expect(chip?.readers).toContain('fix#1');
});

test('PR 404: demonstrate#1 and fix#1 read requirements.md from requirements#1, and fix#1 reads findings from the workflow', () => {
  const flow = pr404();
  for (const key of ['demonstrate#1', 'fix#1']) {
    const chip = nodeOf(flow, key)?.consumed.find((each) => each.label === 'requirements.md');
    expect(chip?.origin).toBe('requirements#1');
    expect(chip?.open?.path).toBe('01-requirements/call-1/out/requirements.md');
  }
  const findings = nodeOf(flow, 'fix#1')?.consumed.find((each) => each.label === 'findings');
  expect(findings?.origin).toBe('workflow');
  expect(findings?.open).toBeUndefined();
});

test('PR 404: the run.all group is one column of eight, the fix loop has its own heading, intake is alone with its source', () => {
  const flow = pr404();
  const group = flow.columns.find((column) => column.heading === 'run.all · 8 in parallel');
  expect(group?.nodes.length).toBe(8);
  expect(flow.columns.some((column) => column.heading?.startsWith('fix loop · iteration 1 of 3'))).toBe(true);
  const first = flow.columns[0];
  expect(first?.nodes.map((node) => node.key)).toEqual(['intake#1']);
  const source = first?.nodes[0]?.consumed.find((each) => each.label === 'source');
  expect(source?.origin).toBe('run.json#/source');
  expect(source?.open).toBeUndefined();
});

test('PR 404: hand-over#1 is the one stop node, red, with workflow_failed', () => {
  const stops = pr404()
    .columns.flatMap((column) => column.nodes)
    .filter((node) => node.stop !== undefined);
  expect(stops.map((node) => [node.key, node.stop])).toEqual([
    ['hand-over#1', { reason: 'workflow_failed', tone: 'err' }],
  ]);
});

test('the golden run: spec.md from file:produced is read by four calls, tests#1 output opens its result.json', () => {
  const flow = golden();
  const spec = nodeOf(flow, 'spec#1')?.produced.find((each) => each.label === 'spec.md');
  expect(spec?.open).toEqual({ name: 'spec.md', path: '01-spec/call-1/out/spec.md' });
  expect(spec?.readers).toEqual(['implement#1', 'implement#2', 'self-review#1', 'publish#1']);
  const output = nodeOf(flow, 'tests#1')?.produced.find((each) => each.label === 'output');
  expect(output?.open).toEqual({ name: 'result.json', path: '03-tests/call-1/result.json' });
  expect(output?.readers).toEqual(['implement#2']);
});

test('the golden run: publish#1 draws no hand-off between its own steps', () => {
  const publish = nodeOf(golden(), 'publish#1');
  expect(publish?.produced.some((chip) => chip.readers?.includes('publish#1'))).toBe(false);
  expect(publish?.produced.some((chip) => chip.label === 'title')).toBe(false);
  expect(publish?.consumed.some((chip) => chip.origin === 'publish#1')).toBe(false);
  expect(publish?.consumed.find((chip) => chip.label === 'ticketKey')?.origin).toBe('workflow');
  expect(nodeOf(golden(), 'implement#2')?.consumed.find((chip) => chip.label === 'feedback')?.origin).toBe('tests#1');
});

let seq = 0;
function build(
  calls: { key: string; consumed?: Record<string, string | null>; outcome?: string; resultPath?: string }[],
  end?: { status: string; stopReason?: string },
) {
  const model = emptyRun();
  const ts = '2026-09-25T09:00:00.000Z';
  for (const call of calls) {
    const [stage, n] = call.key.split('#');
    applyEvent(model, {
      seq: ++seq,
      ts,
      type: 'stage:start',
      key: call.key,
      stage,
      call: Number(n),
      try: 1,
      kind: 'script',
      consumed: call.consumed,
    });
    applyEvent(model, {
      seq: ++seq,
      ts,
      type: 'stage:end',
      key: call.key,
      outcome: call.outcome ?? 'passed',
      resultPath: call.resultPath,
    });
  }
  if (end !== undefined) applyEvent(model, { seq: ++seq, ts, type: 'run:end', ...end });
  return flowOf(model);
}

test('a gitDiff input and an unmatched call directory keep their raw origin', () => {
  const flow = build([{ key: 'a#1', consumed: { diff: 'gitDiff(base..HEAD)', lost: '09-gone/call-3/out/x.md' } }]);
  const chips = nodeOf(flow, 'a#1')?.consumed;
  expect(chips?.find((chip) => chip.label === 'diff')).toEqual({
    dir: 'in',
    label: 'diff',
    origin: 'gitDiff(base..HEAD)',
  });
  const lost = chips?.find((chip) => chip.label === 'x.md');
  expect(lost?.origin).toBe('09-gone/call-3');
  expect(lost?.open?.path).toBe('09-gone/call-3/out/x.md');
});

test('a step pointer from another call names that call as its producer and its field as the chip', () => {
  const flow = build([
    { key: 'a#1', resultPath: '01-a/call-1/result.json' },
    { key: 'b#1', consumed: { title: '01-a/call-1/steps/1-x/result.json#/output/title' } },
  ]);
  expect(nodeOf(flow, 'b#1')?.consumed[0]).toEqual({
    dir: 'in',
    label: 'title',
    origin: 'a#1',
    open: { name: 'result.json', path: '01-a/call-1/steps/1-x/result.json' },
  });
  expect(nodeOf(flow, 'a#1')?.produced[0]).toEqual({
    dir: 'out',
    label: 'title',
    readers: ['b#1'],
    open: { name: 'result.json', path: '01-a/call-1/steps/1-x/result.json' },
  });
});

test('a suspended run draws its stop node amber', () => {
  const flow = build([{ key: 'a#1' }], { status: 'suspended', stopReason: 'budget_exceeded' });
  expect(nodeOf(flow, 'a#1')?.stop).toEqual({ reason: 'budget_exceeded', tone: 'warn' });
});

test('a call in error is the stop node though a later call exists', () => {
  const flow = build([{ key: 'a#1', outcome: 'error' }, { key: 'b#1' }], {
    status: 'failed',
    stopReason: 'stage_error',
  });
  expect(nodeOf(flow, 'a#1')?.stop).toEqual({ reason: 'stage_error', tone: 'err' });
  expect(nodeOf(flow, 'b#1')?.stop).toBeUndefined();
});

test('a completed run has no stop node, and a run with no calls no columns', () => {
  const flow = build([{ key: 'a#1' }], { status: 'completed' });
  expect(flow.columns.flatMap((column) => column.nodes).some((node) => node.stop !== undefined)).toBe(false);
  expect(flowOf(emptyRun()).columns).toEqual([]);
});

test('a running multi-step call draws no hand-off between its own steps before it ends', () => {
  const model = emptyRun();
  const ts = '2026-09-25T09:00:00.000Z';
  applyEvent(model, { seq: ++seq, ts, type: 'stage:start', key: 'a#1', stage: 'a', call: 1, try: 1, kind: 'script' });
  applyEvent(model, {
    seq: ++seq,
    ts,
    type: 'stage:end',
    key: 'a#1',
    outcome: 'passed',
    resultPath: '01-a/call-1/result.json',
  });
  applyEvent(model, {
    seq: ++seq,
    ts,
    type: 'stage:start',
    key: 'publish#1',
    stage: 'publish',
    call: 1,
    try: 1,
    kind: 'script',
  });
  applyEvent(model, {
    seq: ++seq,
    ts,
    type: 'input:materialised',
    key: 'publish#1',
    binding: 'title',
    from: '02-publish/call-1/steps/1-describe/result.json#/output/title',
  });
  applyEvent(model, {
    seq: ++seq,
    ts,
    type: 'input:materialised',
    key: 'publish#1',
    binding: 'other',
    from: '01-a/call-1/steps/1-x/result.json#/output/other',
  });
  const node = nodeOf(flowOf(model), 'publish#1');
  expect(node?.state).toBe('running');
  expect(node?.consumed.map((chip) => [chip.label, chip.origin])).toEqual([['other', 'a#1']]);
});

const goldenOutput = (dir: string) =>
  (JSON.parse(readFileSync(join(GOLDEN_RUN, dir, 'result.json'), 'utf8')) as { output: unknown }).output;
const goldenOutputs = () => ({
  'implement#1': goldenOutput('02-implement/call-1'),
  'implement#2': goldenOutput('02-implement/call-2'),
});

test('the golden run: implement calls draw their commits as a produced chip opening result.json', () => {
  const flow = flowOf(foldRun(readEvents(GOLDEN_RUN)), goldenOutputs());
  const one = nodeOf(flow, 'implement#1')?.produced.find((chip) => chip.label.startsWith('commits'));
  expect(one).toEqual({
    dir: 'out',
    label: 'commits 8954145 17c569c',
    readers: [],
    open: { name: 'result.json', path: '02-implement/call-1/result.json' },
  });
  const two = nodeOf(flow, 'implement#2')?.produced.find((chip) => chip.label.startsWith('commits'));
  expect(two?.label).toBe('commits b4efb0c');
  expect(two?.open?.path).toBe('02-implement/call-2/result.json');
});

test('with no outputs the golden flow draws no commits chip', () => {
  const flow = golden();
  const chips = flow.columns.flatMap((column) => column.nodes).flatMap((node) => node.produced);
  expect(chips.some((chip) => chip.label.startsWith('commits'))).toBe(false);
  expect(JSON.stringify(flowOf(foldRun(readEvents(GOLDEN_RUN)), {}))).toBe(JSON.stringify(flow));
});

test('commitsOf takes tasks[].commit, string commits and { sha } commits, skipping null, non-hex and duplicates', () => {
  expect(commitsOf({ tasks: [{ commit: 'abcdef1234' }, { commit: null }, { commit: 'not a sha' }, {}] })).toEqual([
    'abcdef1234',
  ]);
  expect(commitsOf({ commits: ['1234567', { sha: 'ABCDEF0', message: 'm' }, { sha: 5 }, 7, '1234567'] })).toEqual([
    '1234567',
    'ABCDEF0',
  ]);
  expect(commitsOf({ commits: ['123456'] })).toEqual([]);
  expect(commitsOf(null)).toEqual([]);
  expect(commitsOf('x')).toEqual([]);
  expect(commitsOf({ commits: 'abcdef1' })).toEqual([]);
});

test('a commits label shows three short shas and then the rest as +N', () => {
  const shas = ['1111111aaaa', '2222222', '3333333', '4444444', '5555555'];
  expect(commitsLabel(shas)).toBe('commits 1111111 2222222 3333333 +2');
  expect(commitsLabel(shas.slice(0, 3))).toBe('commits 1111111 2222222 3333333');
});

test('a consumed commits pointer chip is relabelled with the shas and keeps its readers, not duplicated', () => {
  const model = emptyRun();
  const ts = '2026-09-25T09:00:00.000Z';
  applyEvent(model, { seq: 1, ts, type: 'stage:start', key: 'a#1', stage: 'a', call: 1, try: 1, kind: 'script' });
  applyEvent(model, {
    seq: 2,
    ts,
    type: 'stage:end',
    key: 'a#1',
    outcome: 'passed',
    resultPath: '01-a/call-1/result.json',
  });
  applyEvent(model, { seq: 3, ts, type: 'stage:start', key: 'b#1', stage: 'b', call: 1, try: 1, kind: 'script' });
  applyEvent(model, {
    seq: 4,
    ts,
    type: 'input:materialised',
    key: 'b#1',
    binding: 'commits',
    from: '01-a/call-1/result.json#/output/commits',
  });
  const flow = flowOf(model, { 'a#1': { commits: [{ sha: 'abcdef12' }] } });
  expect(nodeOf(flow, 'a#1')?.produced).toEqual([
    {
      dir: 'out',
      label: 'commits abcdef1',
      readers: ['b#1'],
      open: { name: 'result.json', path: '01-a/call-1/result.json' },
    },
  ]);
});
