// The fake Harness: the port suite over an inline script, then what only the fake does: answers picked by key and try
// with no state kept, files written into $STAGE_OUT, and the events of a session (D2, D6, D13).
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createFakeHarness, type HarnessScript, type ScriptedAnswer } from '../../../src/adapters/fake/harness';
import { appendJournal, createJournal } from '../../../src/engine/journal';
import type { HarnessEvent, HarnessRequest } from '../../../src/ports/harness';
import type { HarnessResult } from '../../../src/ports/types';
import { captureEvents, eventIssues } from '../../helpers/ports';
import { harnessSuite } from '../../ports/harness.suite';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sail-fake-harness-'));
  dirs.push(dir);
  return dir;
}

/** A call directory to write into: `<temp>/out`, so its parent is a place an escaping file could land. */
function stageOut(): string {
  const out = join(tempDir(), 'out');
  mkdirSync(out);
  return out;
}

/** A request for call `key`, try `tryNumber`, with its own STAGE_OUT unless `env` is given. */
function request(key: string, tryNumber = 1, env?: Record<string, string>): HarnessRequest {
  return {
    key,
    try: tryNumber,
    prompt: 'Write the spec.',
    cwd: tempDir(),
    env: env ?? { STAGE_IN: tempDir(), STAGE_OUT: stageOut() },
    model: 'fake-model',
    permissions: { read: ['**'], write: ['$STAGE_OUT/**'], commands: [] },
    budget: { maxTurns: 5, maxUsd: 1, maxMinutes: 5 },
    outputSchema: { type: 'object' },
  };
}

function gatedRequest(): { runDir: string; req: HarnessRequest } {
  const runDir = join(tempDir(), 'run');
  const out = join(runDir, '01-a', 'call-1', 'try-2');
  mkdirSync(out, { recursive: true });
  createJournal(runDir);
  return { runDir, req: request('spec#1', 1, { STAGE_OUT: out }) };
}

function journalKey(runDir: string, stage: string): void {
  appendJournal(runDir, {
    key: `${stage}#1`,
    stage,
    call: 1,
    outcome: 'done',
    output: {},
    reason: null,
    files: {},
    resultPath: `01-${stage}/call-1/result.json`,
  });
}

test("an answer with after submits only once its run's journal holds every key it names", async () => {
  const { runDir, req } = gatedRequest();
  let appended = false;
  const harness = createFakeHarness({
    script: {
      spec: [{ outcome: 'done', output: 'ready', delayMs: 5, after: ['x#1', 'y#1'], files: { 'ready.txt': 'ready' } }],
    },
  });
  journalKey(runDir, 'x');
  const timer = setTimeout(() => {
    journalKey(runDir, 'y');
    appended = true;
  }, 80);
  try {
    const result = await harness.run(req);
    expect(appended).toBe(true);
    expect(summary(result)).toBe('ready');
    expect(readFileSync(join(req.env.STAGE_OUT ?? '', 'ready.txt'), 'utf8')).toBe('ready');
  } finally {
    clearTimeout(timer);
  }
});

test('an answer with after ends as aborted when the signal aborts during its wait', async () => {
  const { req } = gatedRequest();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 40);
  try {
    const result = await createFakeHarness({ script: { spec: [{ outcome: 'done', output: {}, after: ['x#1'] }] } }).run(
      { ...req, signal: controller.signal },
    );
    expect(summary(result)).toBe('error: aborted');
  } finally {
    clearTimeout(timer);
  }
});

test('an answer whose after names a key never journaled ends at maxMinutes as budget_exceeded', async () => {
  const { req } = gatedRequest();
  const events: HarnessEvent[] = [];
  const result = await createFakeHarness({
    script: { spec: [{ outcome: 'done', output: {}, delayMs: 40, after: ['x#1'] }] },
  }).run({
    ...req,
    budget: { ...req.budget, maxMinutes: 0.002 },
    onEvent: (event) => {
      events.push(event);
    },
  });
  expect(summary(result)).toBe('error: budget exceeded: maxMinutes 0.002');
  expect(result.outcome === 'error' ? result.reason : null).toBe('budget_exceeded');
  expect(events.find((event) => event.type === 'budget:exceeded')).toEqual({
    type: 'budget:exceeded',
    budget: 'minutes',
    limit: 0.002,
    used: 0.002,
  });
});

test('an empty after needs no run directory', async () => {
  const result = await createFakeHarness({ script: { spec: [{ outcome: 'done', output: 'ready', after: [] }] } }).run(
    request('spec#1', 1, {}),
  );
  expect(summary(result)).toBe('ready');
});

test('after waits through a corrupt journal until it is readable', async () => {
  const { runDir, req } = gatedRequest();
  const path = join(runDir, 'journal.ndjson');
  writeFileSync(path, 'corrupt\n');
  let repaired = false;
  const timer = setTimeout(() => {
    writeFileSync(path, '');
    journalKey(runDir, 'x');
    repaired = true;
  }, 40);
  try {
    const result = await createFakeHarness({
      script: { spec: [{ outcome: 'done', output: 'ready', after: ['x#1'] }] },
    }).run(req);
    expect(repaired).toBe(true);
    expect(summary(result)).toBe('ready');
  } finally {
    clearTimeout(timer);
  }
});

for (const hasStageOut of [true, false]) {
  test(`an answer with after and no journal above STAGE_OUT ends in error naming it (${hasStageOut ? 'missing' : 'absent'})`, async () => {
    const result = await createFakeHarness({ script: { spec: [{ outcome: 'done', output: {}, after: ['x#1'] }] } }).run(
      request('spec#1', 1, hasStageOut ? { STAGE_OUT: stageOut() } : {}),
    );
    expect(summary(result)).toBe('error: fake harness: after needs a run directory above STAGE_OUT');
  });
}

const done = (output: unknown): ScriptedAnswer => ({ outcome: 'done', output });

/** A result as one value: a done result's output, or `<outcome>: <reason or message>`. */
function summary(result: HarnessResult): unknown {
  if (result.outcome === 'done') return result.output;
  return `${result.outcome}: ${result.outcome === 'blocked' ? result.reason : result.message}`;
}

/** The session's last event, a session end without its `reason`: that is the harness's own word. */
function sessionEnd(events: readonly HarnessEvent[]): unknown {
  const last = events.at(-1);
  if (last?.type !== 'harness:session_end') return last;
  const { reason: _reason, ...end } = last;
  return end;
}

/** Each event's type, with a usage update's turn and a message's text. */
const labels = (events: readonly HarnessEvent[]): string[] =>
  events.map((event) => {
    if (event.type === 'usage:update') return `usage:update ${event.turn}`;
    if (event.type === 'agent:message') return `agent:message ${event.text}`;
    return event.type;
  });

const SUITE: HarnessScript = {
  spec: [
    {
      outcome: 'done',
      output: { summary: 'Add a --shout flag.' },
      files: { 'spec.md': '# Spec\n' },
      messages: ['Spec written.'],
      turns: 2,
      usage: { costUsd: 0.25 },
    },
  ],
  review: [{ outcome: 'blocked', reason: 'The brief has no acceptance criteria.' }],
  implement: [{ outcome: 'error', message: 'model overloaded' }],
  tests: [{ outcome: 'done', output: {}, turns: 9 }],
};

harnessSuite('fake', async () => ({
  adapter: createFakeHarness({ script: SUITE }),
  world: {
    done: request('spec#1'),
    blocked: request('review#1'),
    error: request('implement#1'),
    overTurns: request('tests#1'),
  },
}));

const Spec = z.object({ summary: z.string() });
const INVALID = { summary: 3 };
const VALID = { summary: 'Add a --shout flag.' };

test('an answer scripted invalid then valid gives invalid output on try 1, and valid output from try 2 on', async () => {
  const harness = createFakeHarness({ script: { spec: [done(INVALID), done(VALID)] } });
  const outputs: unknown[] = [];
  for (const tryNumber of [1, 2, 3]) outputs.push(summary(await harness.run(request('spec#1', tryNumber))));
  expect(outputs).toEqual([INVALID, VALID, VALID]);
  expect(outputs.map((output) => Spec.safeParse(output).success)).toEqual([false, true, true]);
});

test("a call's own key comes before its stage's, and a key with no answer is an error naming it", async () => {
  const harness = createFakeHarness({
    script: { spec: [done('spec')], 'spec#2': [done('spec#2')], 'publish/describe': [done('publish/describe')] },
  });
  const answers: unknown[] = [];
  for (const key of ['spec#1', 'spec#2', 'spec#3', 'publish#1/describe', 'review#1']) {
    answers.push(summary(await harness.run(request(key))));
  }
  expect(answers).toEqual([
    'spec',
    'spec#2',
    'spec',
    'publish/describe',
    'error: fake harness: nothing scripted for review#1',
  ]);
});

test('a new instance given the same script answers a try as the first did, though it never ran the tries before', async () => {
  const script: HarnessScript = { spec: [done(INVALID), done(VALID)] };
  const resumed = await createFakeHarness({ script }).run(request('spec#1', 2));
  const first = createFakeHarness({ script });
  await first.run(request('spec#1', 1));
  const original = await first.run(request('spec#1', 2));
  expect(summary(resumed)).toEqual(VALID);
  expect(resumed).toEqual(original);
});

test("an answer's files land in STAGE_OUT, and files with no STAGE_OUT or outside it are an error", async () => {
  const harness = createFakeHarness({
    script: {
      spec: [{ outcome: 'done', output: {}, files: { 'spec.md': '# Spec\n' } }],
      review: [{ outcome: 'done', output: {}, files: { '../escape.md': 'out of bounds\n' } }],
    },
  });
  const out = stageOut();
  const written = await harness.run(request('spec#1', 1, { STAGE_OUT: out }));
  const spec = join(out, 'spec.md');
  expect([summary(written), existsSync(spec) && readFileSync(spec, 'utf8')]).toEqual([{}, '# Spec\n']);

  const nowhere = await harness.run(request('spec#1', 1, {}));
  const escaping = await harness.run(request('review#1', 1, { STAGE_OUT: out }));
  expect([summary(nowhere), escaping.outcome]).toEqual(['error: fake harness: files need STAGE_OUT', 'error']);
  expect(existsSync(join(out, '..', 'escape.md'))).toBe(false);
});

test('a script path is read on every run, and one that is not JSON is an error naming the file', async () => {
  const path = join(tempDir(), 'harness.json');
  writeFileSync(path, JSON.stringify({ spec: [done('first')] }));
  const harness = createFakeHarness({ script: path });
  const first = summary(await harness.run(request('spec#1')));
  writeFileSync(path, JSON.stringify({ spec: [done('second')] }));
  const second = summary(await harness.run(request('spec#1')));
  writeFileSync(path, '{ "spec": [');
  const broken = await harness.run(request('spec#1'));
  expect([first, second, broken.outcome]).toEqual(['first', 'second', 'error']);
  expect(String(summary(broken))).toContain(path);
});

test('an abort before the run or during its delay ends it at once as aborted, the latter after error:harness', async () => {
  const harness = createFakeHarness({ script: { spec: [{ outcome: 'done', output: {}, delayMs: 10_000 }] } });
  expect(summary(await harness.run({ ...request('spec#1'), signal: AbortSignal.abort() }))).toBe('error: aborted');

  const capture = captureEvents<HarnessEvent>();
  const controller = new AbortController();
  const started = Date.now();
  const running = harness.run({ ...request('spec#1'), signal: controller.signal, onEvent: capture.emit });
  setTimeout(() => controller.abort(), 20);
  const result = await running;
  expect(summary(result)).toBe('error: aborted');
  expect(labels(capture.events)).toContain('error:harness');
  expect(Date.now() - started).toBeLessThan(5_000);
});

test('the session id names the call, and the try after the first', async () => {
  const harness = createFakeHarness({ script: { spec: [done({})], 'publish/describe': [done({})] } });
  const runs: [string, number][] = [
    ['spec#1', 1],
    ['spec#1', 2],
    ['publish#1/describe', 1],
  ];
  const ids: string[] = [];
  for (const [key, tryNumber] of runs) ids.push((await harness.run(request(key, tryNumber))).sessionId);
  expect(ids).toEqual(['fake-session-spec-1', 'fake-session-spec-1-try-2', 'fake-session-publish-1-describe']);
});

test("a session emits its start, each message, a usage update per turn and its end, and keeps the answer's transcript and usage", async () => {
  const answer: ScriptedAnswer = {
    outcome: 'done',
    output: VALID,
    messages: ['Reading the brief.', 'Spec written.'],
    turns: 2,
    usage: { costUsd: 0.25, outputTokens: 900 },
  };
  const harness = createFakeHarness({ script: { spec: [answer], review: [done({})] } });
  const capture = captureEvents<HarnessEvent>();
  const result = await harness.run({ ...request('spec#1'), onEvent: capture.emit });
  expect(labels(capture.events)).toEqual([
    'harness:session_start',
    'agent:message Reading the brief.',
    'agent:message Spec written.',
    'usage:update 1',
    'usage:update 2',
    'harness:session_end',
  ]);
  expect(capture.events[0]).toEqual({
    type: 'harness:session_start',
    adapter: 'fake',
    sessionId: 'fake-session-spec-1',
    model: 'fake-model',
  });
  expect({ transcript: result.transcript, usage: result.usage, raw: result.raw }).toEqual({
    transcript: 'assistant: Reading the brief.\nassistant: Spec written.',
    usage: { costUsd: 0.25, outputTokens: 900 },
    raw: answer,
  });

  const bare = await harness.run(request('review#1'));
  expect({ transcript: bare.transcript, usage: bare.usage }).toEqual({ transcript: '', usage: { costUsd: 0 } });
});

test('an error answer, or one over maxTurns, ends as error with its message, after error:harness', async () => {
  const harness = createFakeHarness({
    script: {
      implement: [{ outcome: 'error', message: 'model overloaded' }],
      tests: [{ outcome: 'done', output: {}, turns: 3 }],
    },
  });
  const failed = captureEvents<HarnessEvent>();
  const error = await harness.run({ ...request('implement#1'), onEvent: failed.emit });
  const over = captureEvents<HarnessEvent>();
  const overTurns = await harness.run({
    ...request('tests#1'),
    budget: { maxTurns: 1, maxUsd: 1, maxMinutes: 5 },
    onEvent: over.emit,
  });
  expect([summary(error), summary(overTurns)]).toEqual([
    'error: model overloaded',
    'error: budget exceeded: maxTurns 1',
  ]);
  expect([labels(failed.events), labels(over.events).slice(-2)]).toEqual([
    ['harness:session_start', 'error:harness', 'harness:session_end'],
    ['error:harness', 'harness:session_end'],
  ]);
});

test('an error answer scripted with usage_limit and resetsAt returns both, and its session ends with reason usage_limit', async () => {
  const resetsAt = '2026-10-28T14:20:00.000Z';
  const harness = createFakeHarness({
    script: {
      spec: [{ outcome: 'error', reason: 'usage_limit', message: "You've hit your session limit", resetsAt }],
    },
  });
  const capture = captureEvents<HarnessEvent>();
  const result = await harness.run({ ...request('spec#1'), onEvent: capture.emit });
  expect(result).toMatchObject({
    outcome: 'error',
    message: "You've hit your session limit",
    reason: 'usage_limit',
    resetsAt,
  });
  const end = capture.events.at(-1);
  expect(end).toMatchObject({ type: 'harness:session_end', outcome: 'error', reason: 'usage_limit' });
});

test('an error answer scripted with a scope returns it', async () => {
  const harness = createFakeHarness({
    script: { spec: [{ outcome: 'error', reason: 'usage_limit', scope: 'model', message: 'out of usage credits' }] },
  });
  const result = await harness.run(request('spec#1'));
  expect(result).toMatchObject({ outcome: 'error', reason: 'usage_limit', scope: 'model' });
});

test('a done, blocked or failed session ends with its session id, its outcome, the turns it ran and all it spent', async () => {
  const usage = { costUsd: 0.25, inputTokens: 1200, outputTokens: 900 };
  const harness = createFakeHarness({
    script: {
      spec: [{ outcome: 'done', output: VALID, turns: 2, usage }],
      review: [{ outcome: 'blocked', reason: 'The brief has no acceptance criteria.', usage: { costUsd: 0.125 } }],
      implement: [{ outcome: 'error', message: 'model overloaded' }],
    },
  });
  const ends: unknown[] = [];
  for (const key of ['spec#1', 'review#1', 'implement#1']) {
    const capture = captureEvents<HarnessEvent>();
    await harness.run({ ...request(key), onEvent: capture.emit });
    ends.push(sessionEnd(capture.events));
  }
  const counted = { toolCalls: 0, denials: 0 };
  expect(ends).toEqual([
    { type: 'harness:session_end', sessionId: 'fake-session-spec-1', outcome: 'done', turns: 2, ...counted, usage },
    {
      type: 'harness:session_end',
      sessionId: 'fake-session-review-1',
      outcome: 'blocked',
      turns: 1,
      ...counted,
      usage: { costUsd: 0.125 },
    },
    {
      type: 'harness:session_end',
      sessionId: 'fake-session-implement-1',
      outcome: 'error',
      turns: 0,
      ...counted,
      usage: { costUsd: 0 },
    },
  ]);
});

test('a session over maxTurns fails as budget_exceeded: budget:exceeded, then error:harness, then its end with what it spent', async () => {
  const usage = { costUsd: 0.75, outputTokens: 300 };
  const harness = createFakeHarness({ script: { tests: [{ outcome: 'done', output: {}, turns: 3, usage }] } });
  const capture = captureEvents<HarnessEvent>();
  const result = await harness.run({
    ...request('tests#1'),
    budget: { maxTurns: 1, maxUsd: 1, maxMinutes: 5 },
    onEvent: capture.emit,
  });
  expect({ result: summary(result), reason: result.outcome === 'error' ? result.reason : undefined }).toEqual({
    result: 'error: budget exceeded: maxTurns 1',
    reason: 'budget_exceeded',
  });
  expect(labels(capture.events)).toEqual([
    'harness:session_start',
    'usage:update 1',
    'budget:exceeded',
    'error:harness',
    'harness:session_end',
  ]);
  expect(capture.events.filter((event) => event.type === 'budget:exceeded')).toEqual([
    { type: 'budget:exceeded', budget: 'turns', limit: 1, used: 1 },
  ]);
  expect(sessionEnd(capture.events)).toEqual({
    type: 'harness:session_end',
    sessionId: 'fake-session-tests-1',
    outcome: 'error',
    turns: 1,
    toolCalls: 0,
    denials: 0,
    usage: { costUsd: 0.25, outputTokens: 100 },
  });
  expect(eventIssues(capture.stamped('tests#1'))).toEqual([]);
});

test('a session that fails keeps the messages it had sent as its transcript, and ends with what it had spent', async () => {
  const usage = { costUsd: 0.5, outputTokens: 200 };
  const harness = createFakeHarness({
    script: {
      spec: [{ outcome: 'done', output: {}, messages: ['Reading the brief.', 'Spec written.'], turns: 2, usage }],
    },
  });
  const controller = new AbortController();
  const capture = captureEvents<HarnessEvent>();
  const result = await harness.run({
    ...request('spec#1'),
    signal: controller.signal,
    onEvent: (event) => {
      capture.emit(event);
      if (event.type === 'usage:update') controller.abort();
    },
  });
  const spent = { costUsd: 0.25, outputTokens: 100 };
  expect({ result: summary(result), transcript: result.transcript, usage: result.usage }).toEqual({
    result: 'error: aborted',
    transcript: 'assistant: Reading the brief.\nassistant: Spec written.',
    usage: spent,
  });
  expect(sessionEnd(capture.events)).toEqual({
    type: 'harness:session_end',
    sessionId: 'fake-session-spec-1',
    outcome: 'error',
    turns: 1,
    toolCalls: 0,
    denials: 0,
    usage: spent,
  });
});

test('a session that fails after spending reports what it spent: the turns it ran, or all of them', async () => {
  const usage = { costUsd: 0.4, inputTokens: 1000, outputTokens: 300 };
  const harness = createFakeHarness({
    script: {
      tests: [{ outcome: 'done', output: {}, turns: 4, usage }],
      review: [{ outcome: 'done', output: {}, turns: 2, usage, files: { 'review.md': 'ok' } }],
    },
  });
  const over = captureEvents<HarnessEvent>();
  const overTurns = await harness.run({
    ...request('tests#1'),
    budget: { maxTurns: 2, maxUsd: 1, maxMinutes: 5 },
    onEvent: over.emit,
  });
  const noOut = await harness.run(request('review#1', 1, { STAGE_IN: tempDir() }));
  const lastUpdate = over.events.findLast((event) => event.type === 'usage:update');
  expect({
    over: [overTurns.outcome, overTurns.usage],
    lastCost: lastUpdate?.type === 'usage:update' ? lastUpdate.costUsdSoFar : undefined,
    noOut: [noOut.outcome, noOut.usage],
  }).toEqual({
    over: ['error', { costUsd: 0.2, inputTokens: 500, outputTokens: 150 }],
    lastCost: 0.2,
    noOut: ['error', usage],
  });
});

test('an abort from a usage update stops the session there: no more turns, no files, and the spend so far', async () => {
  const usage = { costUsd: 0.75, outputTokens: 300 };
  const harness = createFakeHarness({
    script: { spec: [{ outcome: 'done', output: {}, turns: 3, usage, files: { 'spec.md': '# Spec\n' } }] },
  });
  const controller = new AbortController();
  const capture = captureEvents<HarnessEvent>();
  const out = stageOut();
  const result = await harness.run({
    ...request('spec#1', 1, { STAGE_OUT: out }),
    signal: controller.signal,
    onEvent: (event) => {
      capture.emit(event);
      if (event.type === 'usage:update') controller.abort();
    },
  });
  expect({
    result: [summary(result), result.usage],
    events: labels(capture.events),
    written: existsSync(join(out, 'spec.md')),
  }).toEqual({
    result: ['error: aborted', { costUsd: 0.25, outputTokens: 100 }],
    events: ['harness:session_start', 'usage:update 1', 'error:harness', 'harness:session_end'],
    written: false,
  });
});

test("a failure the session didn't foresee still carries its spend, and still ends the session", async () => {
  const usage = { costUsd: 0.4, outputTokens: 300 };
  const harness = createFakeHarness({
    script: { spec: [{ outcome: 'done', output: {}, turns: 2, usage, files: { 'notes/spec.md': '# Spec\n' } }] },
  });
  // A file named notes stands where the answer's folder would go, so its file can't be written.
  const out = stageOut();
  writeFileSync(join(out, 'notes'), 'in the way');
  const capture = captureEvents<HarnessEvent>();
  const unwritable = await harness.run({ ...request('spec#1', 1, { STAGE_OUT: out }), onEvent: capture.emit });
  const deaf = await harness.run({
    ...request('spec#1'),
    onEvent: () => {
      throw new Error('not listening');
    },
  });
  expect({
    unwritable: [unwritable.outcome, unwritable.usage, labels(capture.events)],
    deaf: [summary(deaf), deaf.usage],
  }).toEqual({
    unwritable: [
      'error',
      usage,
      ['harness:session_start', 'usage:update 1', 'usage:update 2', 'error:harness', 'harness:session_end'],
    ],
    deaf: ['error: fake harness: not listening', { costUsd: 0 }],
  });
});

test.each([
  ['null', null],
  ['undefined', undefined],
  ['a string', 'no'],
])(
  'an onEvent that throws %s after a usage update still gets an error result with the spend, and the end',
  async (_, thrown) => {
    const usage = { costUsd: 0.5 };
    const harness = createFakeHarness({ script: { spec: [{ outcome: 'done', output: {}, turns: 2, usage }] } });
    const capture = captureEvents<HarnessEvent>();
    const result = await harness.run({
      ...request('spec#1'),
      onEvent: (event) => {
        capture.emit(event);
        if (event.type === 'usage:update') throw thrown;
      },
    });
    expect({ result: [summary(result), result.usage], events: labels(capture.events) }).toEqual({
      result: [`error: fake harness: ${String(thrown)}`, { costUsd: 0.25 }],
      events: ['harness:session_start', 'usage:update 1', 'error:harness', 'harness:session_end'],
    });
  },
);

test('the fake declares structured output, usage, abort and a turns, dollar and minute budget, and no permissions', () => {
  expect(createFakeHarness({ script: {} }).capabilities()).toEqual({
    structuredOutput: true,
    permissions: false,
    usage: true,
    abort: true,
    budgets: ['turns', 'usd', 'minutes'],
    resume: true,
  });
});

// The dollar and minute budgets (D13): as claude-code does, the fake ends a session once a turn before its last has
// spent maxUsd, and ends a scripted delay at maxMinutes.

/** implement#1's answer in the fixture: five turns that spend $0.476 in all, $0.0952 each. */
const IMPLEMENT: ScriptedAnswer = { outcome: 'done', output: {}, turns: 5, usage: { costUsd: 0.476 } };

const dollarsOf = (usage: { costUsd: number }) => Math.round(usage.costUsd * 1e6) / 1e6;

/** Runs `answer` as implement#1 with `budget` over the request's own, and what it emitted. */
async function ranWith(answer: ScriptedAnswer, budget: Partial<HarnessRequest['budget']>) {
  const harness = createFakeHarness({ script: { implement: [answer] } });
  const capture = captureEvents<HarnessEvent>();
  const base = request('implement#1');
  const result = await harness.run({ ...base, budget: { ...base.budget, ...budget }, onEvent: capture.emit });
  return { result, events: capture.events };
}

test('a session handed $0.1875 ends after the turn that reaches it: budget_exceeded, two usage updates, $0.1904 spent, and a usd budget:exceeded', async () => {
  const { result, events } = await ranWith(IMPLEMENT, { maxUsd: 0.1875 });
  expect({
    result: summary(result),
    reason: result.outcome === 'error' ? result.reason : undefined,
    usage: dollarsOf(result.usage),
    events: labels(events),
    exceeded: events.flatMap((event) =>
      event.type === 'budget:exceeded' ? [{ ...event, used: dollarsOf({ costUsd: event.used }) }] : [],
    ),
  }).toEqual({
    result: 'error: budget exceeded: maxUsd 0.1875',
    reason: 'budget_exceeded',
    usage: 0.1904,
    events: [
      'harness:session_start',
      'usage:update 1',
      'usage:update 2',
      'budget:exceeded',
      'error:harness',
      'harness:session_end',
    ],
    exceeded: [{ type: 'budget:exceeded', budget: 'usd', limit: 0.1875, used: 0.1904 }],
  });
});

test('a session whose last turn reaches maxUsd completes: the last turn may pass it', async () => {
  const { result, events } = await ranWith(IMPLEMENT, { maxUsd: 0.476 });
  expect({ outcome: result.outcome, usage: dollarsOf(result.usage), turns: labels(events).length }).toEqual({
    outcome: 'done',
    usage: 0.476,
    turns: 7,
  });
});

test('maxUsd 0 is refused as claude-code refuses --max-budget-usd 0: an error before any session starts', async () => {
  const { result, events } = await ranWith({ ...IMPLEMENT, turns: 1 }, { maxUsd: 0 });
  expect([summary(result), labels(events)]).toEqual([
    'error: fake harness: maxUsd must be more than 0, as claude-code refuses --max-budget-usd 0',
    [],
  ]);
});

test('with a tiny maxUsd, a two-turn answer ends after its first turn', async () => {
  const { result, events } = await ranWith({ ...IMPLEMENT, turns: 2 }, { maxUsd: 0.000001 });
  expect([summary(result), labels(events).filter((label) => label.startsWith('usage'))]).toEqual([
    'error: budget exceeded: maxUsd 0.000001',
    ['usage:update 1'],
  ]);
});

test('a delay longer than maxMinutes ends the session at maxMinutes, budget_exceeded with a minutes budget:exceeded, and one with a minute to spare completes', async () => {
  const slow: ScriptedAnswer = { outcome: 'done', output: {}, delayMs: 1000 };
  const started = performance.now();
  const over = await ranWith(slow, { maxMinutes: 50 / 60_000 });
  const took = performance.now() - started;
  const spare = await ranWith(slow, { maxMinutes: 1 });
  expect({
    over: summary(over.result),
    reason: over.result.outcome === 'error' ? over.result.reason : undefined,
    exceeded: over.events.filter((event) => event.type === 'budget:exceeded'),
    early: took < 800,
    spare: spare.result.outcome,
  }).toEqual({
    over: `error: budget exceeded: maxMinutes ${50 / 60_000}`,
    reason: 'budget_exceeded',
    exceeded: [{ type: 'budget:exceeded', budget: 'minutes', limit: 50 / 60_000, used: 50 / 60_000 }],
    early: true,
    spare: 'done',
  });
});

test('a request that resumes a session runs under that session id and reports it', async () => {
  const events: HarnessEvent[] = [];
  const harness = createFakeHarness({ script: { work: [{ outcome: 'done', output: { ok: true } }] } });
  const result = await harness.run({
    ...request('work#2'),
    resume: { sessionId: 'fake-session-work-1', spent: { costUsd: 0.5 } },
    onEvent: (event) => {
      events.push(event);
    },
  });
  expect({
    id: result.sessionId,
    types: events.map((event) => event.type),
    ids: events.map((event) => ('sessionId' in event ? event.sessionId : null)),
  }).toEqual({
    id: 'fake-session-work-1',
    types: ['harness:session_start', 'usage:update', 'harness:session_end'],
    ids: ['fake-session-work-1', null, 'fake-session-work-1'],
  });
  expect(harness.capabilities().resume).toBe(true);
});

test('an answer with resumedUsage reports it on a resumed request and usage on a fresh one', async () => {
  const harness = createFakeHarness({
    script: {
      work: [
        {
          outcome: 'done',
          output: {},
          usage: { costUsd: 0.5, cacheWriteTokens: 9000 },
          resumedUsage: { costUsd: 0.05, cacheReadTokens: 9000 },
        },
      ],
    },
  });
  const fresh = await harness.run(request('work#1'));
  const resumed = await harness.run({ ...request('work#2'), resume: { sessionId: 's', spent: { costUsd: 0.5 } } });
  expect({ fresh: fresh.usage, resumed: resumed.usage }).toEqual({
    fresh: { costUsd: 0.5, cacheWriteTokens: 9000 },
    resumed: { costUsd: 0.05, cacheReadTokens: 9000 },
  });
});

describe('a request marked memoryPrompt', () => {
  const ENTRY = { id: 'demo', memory: 'Say so.', source: 'ADW-628', when: { keywords: ['report'] } };
  const costly: ScriptedAnswer = {
    outcome: 'done',
    output: { summary: 'x' },
    memory: { entry: ENTRY },
    usage: { costUsd: 0.5 },
    turns: 2,
  };

  test('submits the scripted memory value, resuming the session', async () => {
    const harness = createFakeHarness({ script: { spec: [costly] } });
    const result = await harness.run({
      ...request('spec#1'),
      memoryPrompt: true,
      resume: { sessionId: 'fake-session-spec-1', spent: { costUsd: 0.5 } },
    });
    expect(result).toMatchObject({ outcome: 'done', output: { entry: ENTRY }, sessionId: 'fake-session-spec-1' });
  });

  test('submits { entry: null } and spends nothing when none is scripted', async () => {
    const harness = createFakeHarness({ script: { spec: [{ ...costly, memory: undefined }] } });
    const result = await harness.run({ ...request('spec#1'), memoryPrompt: true });
    expect(result).toMatchObject({ outcome: 'done', output: { entry: null }, usage: { costUsd: 0 } });
  });

  test('leaves the unmarked request on its own answer', async () => {
    const harness = createFakeHarness({ script: { spec: [costly] } });
    const result = await harness.run(request('spec#1'));
    expect(result).toMatchObject({ outcome: 'done', output: { summary: 'x' }, usage: { costUsd: 0.5 } });
  });
});
