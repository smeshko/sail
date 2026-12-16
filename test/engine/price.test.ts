// pricedHarness(): a session's tokens recorded at an alias's price, its dollar cap enforced at that price.
import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeCodeHarness } from '../../src/adapters/claude-code';
import { createFakeHarness, type ScriptedAnswer } from '../../src/adapters/fake/harness';
import { costOf, pricedHarness, UNCAPPED_USD } from '../../src/engine/price';
import type { Harness, HarnessEvent, HarnessRequest } from '../../src/ports/harness';
import type { HarnessResult } from '../../src/ports/types';
import { assistantText, assistantToolUse, init, resultError, scriptedQuery } from '../helpers/claude-code';

const PRICE = { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 };

function request(maxUsd: number, change: Partial<HarnessRequest> = {}): HarnessRequest {
  return {
    key: 'spec#1',
    try: 1,
    prompt: 'p',
    cwd: '/tmp',
    env: {},
    model: 'm',
    permissions: { read: ['**'], write: [], commands: [] },
    budget: { maxTurns: 10, maxUsd, maxMinutes: 5 },
    outputSchema: { type: 'object' },
    ...change,
  };
}

/** A fake session of `turns` turns spending `inputTokens` in all, whose own cost is a 0.01 the price must replace. */
function fake(
  turns: number,
  tokens: Partial<NonNullable<Extract<ScriptedAnswer, { outcome: 'done' }>['usage']>>,
): Harness {
  return createFakeHarness({
    script: { spec: [{ outcome: 'done', output: {}, turns, usage: { costUsd: 0.01, ...tokens } }] },
  });
}

async function run(harness: Harness, req: HarnessRequest) {
  const events: HarnessEvent[] = [];
  const result = await harness.run({ ...req, onEvent: (event) => events.push(event) });
  return { events, result };
}

const ofType = <T extends HarnessEvent['type']>(events: HarnessEvent[], type: T) =>
  events.filter((event): event is Extract<HarnessEvent, { type: T }> => event.type === type);

test('costOf is the four token counts at their rates per million, to 6 decimals, a count left out being 0', () => {
  const price = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
  expect(costOf({ input: 1000, output: 500, cacheRead: 2000, cacheWrite: 400 }, price)).toBe(0.0126);
  expect(costOf({ input: 1 }, { ...price, input: 0.1234567 })).toBe(0);
  expect(costOf({}, price)).toBe(0);
  expect(costOf({ input: 1_234_567 }, { ...price, input: 1.111111 })).toBe(1.371741);
});

test('every usage:update, the session end and the result carry the tokens at the price, not the harness figure', async () => {
  const price = { input: 2, output: 10, cacheRead: 0.5, cacheWrite: 3 };
  const harness = pricedHarness(
    fake(1, { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 2_000_000 }),
    price,
  );
  const { events, result } = await run(harness, request(100));
  expect(ofType(events, 'usage:update').map((e) => e.costUsdSoFar)).toEqual([4]);
  expect(ofType(events, 'harness:session_end').map((e) => e.usage.costUsd)).toEqual([4]);
  expect(result.usage.costUsd).toBe(4);
  expect(result.outcome).toBe('done');
});

test('the inner harness is handed UNCAPPED_USD, and its name and capabilities are its own', async () => {
  let seen: HarnessRequest | undefined;
  const inner: Harness = {
    name: 'inner',
    capabilities: () => ({ structuredOutput: true, permissions: true, usage: true, abort: true, budgets: ['usd'] }),
    run: async (req) => {
      seen = req;
      return { outcome: 'blocked', reason: 'r', sessionId: 's', usage: { costUsd: 0 }, transcript: '', raw: null };
    },
  };
  const wrapped = pricedHarness(inner, PRICE);
  await wrapped.run(request(2));
  expect(seen?.budget.maxUsd).toBe(UNCAPPED_USD);
  expect(seen?.budget.maxTurns).toBe(10);
  expect([wrapped.name, wrapped.capabilities().budgets]).toEqual(['inner', ['usd']]);
});

test('a warning comes once at 80% of the step cap, and a session that stays under the cap is done', async () => {
  const harness = pricedHarness(fake(4, { inputTokens: 4_000_000 }), PRICE);
  const { events, result } = await run(harness, request(4.5));
  expect(ofType(events, 'budget:warning')).toEqual([{ type: 'budget:warning', budget: 'usd', limit: 4.5, used: 4 }]);
  expect(ofType(events, 'budget:exceeded')).toEqual([]);
  expect(result.outcome).toBe('done');
});

test('a session whose tokens reach the cap is cut: one budget:exceeded, error budget_exceeded, the priced usage', async () => {
  const harness = pricedHarness(fake(4, { inputTokens: 4_000_000 }), PRICE);
  const { events, result } = await run(harness, request(2.5));
  expect(ofType(events, 'budget:exceeded')).toEqual([{ type: 'budget:exceeded', budget: 'usd', limit: 2.5, used: 3 }]);
  expect(ofType(events, 'budget:warning').length).toBe(1);
  expect(ofType(events, 'usage:update').map((e) => e.costUsdSoFar)).toEqual([1, 2, 3]);
  expect(result).toMatchObject({
    outcome: 'error',
    reason: 'budget_exceeded',
    message: 'budget exceeded: maxUsd 2.5',
    usage: { costUsd: 3 },
  });
  expect(ofType(events, 'harness:session_end').map((e) => [e.outcome, e.reason, e.usage.costUsd])).toEqual([
    ['error', 'budget_exceeded', 3],
  ]);
});

/** A harness that ignores its signal: it spends `tokens`, reports it, and submits. */
function stubborn(inputTokens: number): Harness {
  return {
    name: 'stubborn',
    capabilities: () => ({ structuredOutput: true, permissions: true, usage: true, abort: false, budgets: [] }),
    run: async (req): Promise<HarnessResult> => {
      req.onEvent?.({
        type: 'usage:update',
        turn: 1,
        tokens: { input: inputTokens, cacheRead: 0, cacheWrite: 0, output: 0 },
        costUsdSoFar: 0,
      });
      return {
        outcome: 'done',
        output: {},
        sessionId: 's',
        usage: { inputTokens, costUsd: 0 },
        transcript: '',
        raw: null,
      };
    },
  };
}

test('a session that crosses the cap on its last turn and still submits is kept done, with its priced usage', async () => {
  const { events, result } = await run(pricedHarness(stubborn(5_000_000), PRICE), request(2));
  expect(ofType(events, 'budget:exceeded').length).toBe(1);
  expect(result).toMatchObject({ outcome: 'done', usage: { costUsd: 5 } });
});

test("the inner harness's own dollar budget events are dropped, and its other events pass", async () => {
  const inner: Harness = {
    name: 'noisy',
    capabilities: () => ({ structuredOutput: true, permissions: true, usage: true, abort: true, budgets: [] }),
    run: async (req) => {
      req.onEvent?.({ type: 'budget:warning', budget: 'usd', limit: 1, used: 1 });
      req.onEvent?.({ type: 'budget:exceeded', budget: 'usd', limit: 1, used: 1 });
      req.onEvent?.({ type: 'budget:warning', budget: 'minutes', limit: 5, used: 4 });
      return { outcome: 'blocked', reason: 'r', sessionId: 's', usage: { costUsd: 0 }, transcript: '', raw: null };
    },
  };
  const { events } = await run(pricedHarness(inner, PRICE), request(10));
  expect(events).toEqual([{ type: 'budget:warning', budget: 'minutes', limit: 5, used: 4 }]);
});

test("the caller's abort still aborts the session, and is not reported as a budget the step ran out of", async () => {
  const controller = new AbortController();
  controller.abort();
  const { result } = await run(
    pricedHarness(fake(4, { inputTokens: 4_000_000 }), PRICE),
    request(100, { signal: controller.signal }),
  );
  expect(result).toMatchObject({ outcome: 'error', message: 'aborted' });
  expect(result).not.toHaveProperty('reason', 'budget_exceeded');
});

test('an abort that comes while the session runs reaches the inner harness through the linked signal', async () => {
  const controller = new AbortController();
  let innerAborted = false;
  const inner: Harness = {
    name: 'waits',
    capabilities: () => ({ structuredOutput: true, permissions: true, usage: true, abort: true, budgets: [] }),
    run: async (req) => {
      await new Promise<void>((resolve) => req.signal?.addEventListener('abort', () => resolve()));
      innerAborted = req.signal?.aborted === true;
      return { outcome: 'error', message: 'aborted', sessionId: 's', usage: { costUsd: 0 }, transcript: '', raw: null };
    },
  };
  const pending = pricedHarness(inner, PRICE).run(request(5, { signal: controller.signal }));
  controller.abort();
  await pending;
  expect(innerAborted).toBe(true);
});

test("forget passes through to the inner harness's, and a harness without one gets none", async () => {
  const forgotten: string[] = [];
  const inner: Harness = {
    ...fake(1, {}),
    forget: async ({ sessionId }) => {
      forgotten.push(sessionId);
    },
  };
  await pricedHarness(inner, PRICE).forget?.({ sessionId: 'abc', cwd: '/work' });
  expect({ forgotten, bare: pricedHarness(fake(1, {}), PRICE).forget }).toEqual({
    forgotten: ['abc'],
    bare: undefined,
  });
});

test('a claude-code session on a priced alias is cut at maxUsd by its subagents tokens alone, and interrupted while the third would still run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'sail-price-cc-'));
  try {
    const [cwd, stageIn, stageOut] = ['work', 'in', 'out'].map((name) => join(dir, name)) as [string, string, string];
    for (const path of [cwd, stageIn, stageOut]) mkdirSync(path, { recursive: true });
    const sub = (id: string, text: string) =>
      assistantText(id, text, { usage: { input: 1_000_000 }, parent: 'task-1' });
    const query = scriptedQuery([
      [
        init(),
        assistantToolUse('m1', 'task-1', 'Task', { prompt: 'go' }),
        sub('s1', 'Sub one.'),
        sub('s2', 'Sub two.'),
        { act: 'waitForInterrupt' },
        resultError('error_during_execution', { cost: 0 }),
      ],
    ]);
    const harness = pricedHarness(createClaudeCodeHarness({ env: {}, query }), PRICE);
    const { events, result } = await run(
      harness,
      request(1.5, {
        cwd,
        env: { STAGE_IN: stageIn, STAGE_OUT: stageOut, TRY: '1' },
        model: 'claude-opus-5-5',
      }),
    );
    // The settle's updates (the open turn's close, the result's) follow the cut.
    const cut = events.findIndex((e) => e.type === 'budget:exceeded');
    expect(ofType(events.slice(0, cut), 'usage:update').map((e) => ({ turn: e.turn, cost: e.costUsdSoFar }))).toEqual([
      { turn: 1, cost: 1 },
      { turn: 1, cost: 2 },
    ]);
    expect(ofType(events, 'budget:exceeded')).toEqual([
      { type: 'budget:exceeded', budget: 'usd', limit: 1.5, used: 2 },
    ]);
    expect(ofType(events, 'agent:message').map((e) => e.text)).toEqual(['Sub one.', 'Sub two.']);
    expect(result).toMatchObject({
      outcome: 'error',
      reason: 'budget_exceeded',
      message: 'budget exceeded: maxUsd 1.5',
    });
    expect(query.interrupts).toBe(1);
    expect(ofType(events, 'harness:session_end').map((e) => e.reason)).toEqual(['budget_exceeded']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
