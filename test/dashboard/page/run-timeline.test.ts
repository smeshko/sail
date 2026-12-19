// The run timeline's model (ADW-674): lanes on the run's time axis, a group's and a loop iteration's headings, the
// critical path, ticks for calls too short to see, and a running call's bar growing with `now`. PR 404's recorded run
// is the input.
import { expect, test } from 'bun:test';
import { applyEvent, emptyRun, foldRun } from '../../../src/dashboard/page/run-model';
import { timelineOf } from '../../../src/dashboard/page/run-timeline';
import { readEvents } from '../../../src/events/consumers/ndjson';
import { PR_404_RUN as PR_404 } from '../../helpers/dashboard';

test("PR 404's run heads its eight parallel calls run.all · 8 in parallel · 5m 31s, its fix iteration fix loop · iteration 1 of 3, and names fix#1 first on its critical path at 54%", () => {
  const timeline = timelineOf(foldRun(readEvents(PR_404)), 0);
  expect(timeline?.spanMs).toBe(1_861_273);
  const group = timeline?.blocks.find((block) => block.heading === 'run.all · 8 in parallel · 5m 31s');
  expect(group?.lanes.map((lane) => lane.key)).toEqual([
    'validate#1',
    'leak-check#1',
    'demonstrate#1',
    'review-requirements#1',
    'review-architecture#1',
    'review-bugs#1',
    'review-tests#1',
    'review-conventions#1',
  ]);
  expect(timeline?.blocks.map((block) => block.heading)).toContain('fix loop · iteration 1 of 3');
  expect(timeline?.critical[0]).toMatchObject({ key: 'fix#1', durationMs: 1_014_336, share: 54 });
  expect(timeline?.critical.map((call) => call.key)).toEqual(['fix#1', 'validate#2', 'demonstrate#1']);
});

test('a call too short to see is a tick', () => {
  const lanes = timelineOf(foldRun(readEvents(PR_404)), 0)?.blocks.flatMap((block) => block.lanes);
  expect(lanes?.find((lane) => lane.key === 'criteria#1')?.tick).toBe(true);
  expect(lanes?.find((lane) => lane.key === 'fix#1')?.tick).toBe(false);
});

test("a running run's axis ends at now, and its running bar grows as now moves", () => {
  const at = { runId: 'x', ts: '2026-09-25T09:00:00.000Z' };
  const model = emptyRun();
  applyEvent(model, {
    ...at,
    seq: 1,
    type: 'run:start',
    source: { kind: 'ticket', ticketKey: 'X-1' },
    workflow: { name: 'w', version: 1 },
    roster: { intake: {}, stages: {} },
  });
  applyEvent(model, {
    ...at,
    seq: 2,
    type: 'stage:start',
    key: 'build#1',
    stage: 'build',
    call: 1,
    try: 1,
    kind: 'script',
  });
  const start = Date.parse(at.ts);
  const early = timelineOf(model, start + 10_000)?.blocks[0]?.lanes[0];
  const late = timelineOf(model, start + 20_000)?.blocks[0]?.lanes[0];
  expect([early?.state, early?.width]).toEqual(['running', 100]);
  expect(late?.width).toBe(100);
  applyEvent(model, {
    ...at,
    ts: '2026-09-25T09:00:05.000Z',
    seq: 3,
    type: 'stage:start',
    key: 'next#1',
    stage: 'next',
    call: 1,
    try: 1,
    kind: 'agent',
  });
  const a = timelineOf(model, start + 10_000)?.blocks[0]?.lanes.find((lane) => lane.key === 'next#1');
  const b = timelineOf(model, start + 20_000)?.blocks[0]?.lanes.find((lane) => lane.key === 'next#1');
  expect(a?.width).toBe(50);
  expect(b?.width).toBe(75);
});

test('a model with no start time gives no timeline, and an unparseable card start is skipped without a throw', () => {
  const model = emptyRun();
  expect(timelineOf(model, 0)).toBeUndefined();
  applyEvent(model, {
    runId: 'x',
    seq: 1,
    ts: '2026-09-25T09:00:00.000Z',
    type: 'run:start',
    source: { kind: 'ticket', ticketKey: 'X-1' },
    workflow: { name: 'w', version: 1 },
    roster: { intake: {}, stages: {} },
  });
  applyEvent(model, {
    runId: 'x',
    seq: 2,
    ts: 'not a time',
    type: 'stage:start',
    key: 'a#1',
    stage: 'a',
    call: 1,
    try: 1,
    kind: 'script',
  });
  expect(timelineOf(model, Date.parse('2026-09-25T09:00:10.000Z'))?.blocks).toEqual([]);
});

test("an ended run's unsettled group and call are measured to its end, not to now, so no share passes 100%", () => {
  const at = { runId: 'x', ts: '2026-09-25T09:00:00.000Z' };
  const model = emptyRun();
  applyEvent(model, {
    ...at,
    seq: 1,
    type: 'run:start',
    source: { kind: 'ticket', ticketKey: 'X-1' },
    workflow: { name: 'w', version: 1 },
    roster: { intake: {}, stages: {} },
  });
  applyEvent(model, { ...at, seq: 2, type: 'all:start', keys: ['a#1', 'b#1'], running: ['a#1', 'b#1'] });
  for (const [seq, key] of [
    [3, 'a#1'],
    [4, 'b#1'],
  ] as const) {
    applyEvent(model, {
      ...at,
      seq,
      type: 'stage:start',
      key,
      stage: key.slice(0, 1),
      call: 1,
      try: 1,
      kind: 'script',
    });
  }
  applyEvent(model, {
    ...at,
    ts: '2026-09-25T09:00:10.000Z',
    seq: 5,
    type: 'run:end',
    status: 'failed',
    stopReason: 'crashed',
    replays: 0,
  });
  const days = Date.parse(at.ts) + 2 * 86_400_000;
  const timeline = timelineOf(model, days);
  expect(timeline?.spanMs).toBe(10_000);
  expect(timeline?.blocks[0]?.heading?.startsWith('run.all · 2 in parallel · 10.0s')).toBe(true);
  expect(timeline?.critical[0]).toMatchObject({ durationMs: 10_000, share: 100 });
  expect(timeline?.blocks[0]?.lanes[0]?.durationMs).toBe(10_000);
});
