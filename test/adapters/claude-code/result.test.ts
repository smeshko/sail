// How a session's ending becomes one HarnessResult: a submission is done or blocked, and everything else is error with
// the provider's text kept. A zero-token or empty result never counts as success (ADR-0008).
import { expect, test } from 'bun:test';
import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { createSessionReader } from '../../../src/adapters/claude-code/messages';
import { type ResultInput, toHarnessResult } from '../../../src/adapters/claude-code/result';
import { HarnessResult } from '../../../src/ports/types';
import {
  assistantText,
  authStatus,
  COST,
  done,
  INVALID_KEY,
  init,
  MODEL,
  modelUsage,
  rateLimitEvent,
  resultError,
  resultSuccess,
  SESSION_ID,
  SPENT,
} from '../../helpers/claude-code';
import { parseIssues } from '../../helpers/ports';

const BUDGET = { maxTurns: 40, maxUsd: 2, maxMinutes: 10 };
const SPEC = { summary: 'Add a flag.', tasks: ['Add it'] };
/** What a session that spent SPENT for COST reports. */
const USAGE = { inputTokens: 120, cacheReadTokens: 5000, cacheWriteTokens: 800, outputTokens: 340, costUsd: COST };

/** The input for a session that said `messages` and ended with `result`, read by the real reader. */
function ending(
  result: SDKResultMessage | undefined,
  messages: SDKMessage[] = [init()],
  extra: Partial<ResultInput> = {},
) {
  const reader = createSessionReader({ adapter: 'claude-code', model: MODEL, now: () => 0 });
  for (const message of messages) reader.read(message);
  reader.settle(result);
  return toHarnessResult({ result, reader: reader.state(), budget: BUDGET, aborted: false, ...extra });
}

/** An ended session as one value: its outcome's own field, its reason, its end reason, and its issues as a result. */
function summary(ended: ReturnType<typeof toHarnessResult>): Record<string, unknown> {
  const { result } = ended;
  return {
    said: result.outcome === 'done' ? result.output : result.outcome === 'blocked' ? result.reason : result.message,
    outcome: result.outcome,
    reason: result.outcome === 'error' ? result.reason : undefined,
    endReason: ended.endReason,
    issues: parseIssues(HarnessResult, result),
  };
}

test('a success that submits done gives done with its output, the session id, the spend from modelUsage at the total cost, and the result as raw', () => {
  const result = resultSuccess({ structured: done(SPEC) });
  const ended = ending(result);
  expect(ended.result).toEqual({
    outcome: 'done',
    output: SPEC,
    sessionId: SESSION_ID,
    usage: USAGE,
    transcript: '',
    raw: result,
  });
  expect({ endReason: ended.endReason, issues: parseIssues(HarnessResult, ended.result) }).toEqual({
    endReason: 'submitted',
    issues: [],
  });
});

test('a success that submits blocked gives blocked with its reason', () => {
  const ended = ending(resultSuccess({ structured: { outcome: 'blocked', reason: 'No acceptance criteria.' } }));
  expect(summary(ended)).toEqual({
    said: 'No acceptance criteria.',
    outcome: 'blocked',
    reason: undefined,
    endReason: 'blocked',
    issues: [],
  });
});

test("an API error keeps the provider's text, once, with any other failure the session reported after it", () => {
  const invalid = resultSuccess({ isError: true, result: INVALID_KEY, cost: 0, models: {} });
  const once = ending(invalid, [init(), assistantText('m1', INVALID_KEY, { error: 'authentication_failed' })]);
  const more = ending(invalid, [init(), authStatus('token expired')]);
  expect([summary(once), summary(more)]).toEqual([
    {
      said: `the session failed: ${INVALID_KEY}`,
      outcome: 'error',
      reason: 'harness',
      endReason: 'failed',
      issues: [],
    },
    {
      said: `the session failed: ${INVALID_KEY}; token expired`,
      outcome: 'error',
      reason: 'harness',
      endReason: 'failed',
      issues: [],
    },
  ]);
});

const LIMIT = "You've hit your session limit · resets 4:20pm (Europe/Sofia)";
const NOW = new Date('2026-10-28T10:00:00Z');

test('an error result whose text says the user hit a limit gives usage_limit with the reset time of the text', () => {
  const limited = resultSuccess({ isError: true, result: LIMIT, cost: 0, models: {} });
  const ended = ending(limited, [init()], { now: NOW });
  expect(summary(ended)).toEqual({
    said: `the session failed: ${LIMIT}`,
    outcome: 'error',
    reason: 'usage_limit',
    endReason: 'usage_limit',
    issues: [],
  });
  expect(ended.result).toMatchObject({ resetsAt: '2026-10-28T14:20:00.000Z' });
});

test('a rejected rate limit event gives usage_limit, and its reset time wins over the text', () => {
  const limited = resultSuccess({ isError: true, result: LIMIT, cost: 0, models: {} });
  const ended = ending(limited, [init(), rateLimitEvent('rejected', 1_793_200_800)], { now: NOW });
  expect(ended.result).toMatchObject({ reason: 'usage_limit', resetsAt: '2026-10-28T15:20:00.000Z' });
  const silent = resultSuccess({ isError: true, result: 'Credit balance too low', cost: 0, models: {} });
  const bare = ending(silent, [init(), rateLimitEvent('rejected')], { now: NOW });
  expect(bare.result.outcome === 'error' && bare.result.reason).toBe('usage_limit');
  expect(bare.result).not.toHaveProperty('resetsAt');
});

test('a rejected rate limit event gives usage_limit to a session that then failed during execution or ended without a result, and not once a later event allowed it again', () => {
  const rejected = rateLimitEvent('rejected', 1_793_200_800);
  const during = ending(resultError('error_during_execution'), [init(), rejected], { now: NOW });
  const none = ending(undefined, [init(), rejected], { now: NOW });
  const allowedAgain = resultSuccess({ isError: true, result: 'API Error: 529 Overloaded', cost: 0, models: {} });
  const recovered = ending(allowedAgain, [init(), rejected, rateLimitEvent('allowed')], { now: NOW });
  const reasons = [during, none, recovered].map(({ result, endReason }) => [
    result.outcome,
    'reason' in result && result.reason,
    endReason,
  ]);
  expect(reasons).toEqual([
    ['error', 'usage_limit', 'usage_limit'],
    ['error', 'usage_limit', 'usage_limit'],
    ['error', 'harness', 'failed'],
  ]);
});

test('a limit text with a time that cannot be read still gives usage_limit, with no reset time', () => {
  const limited = resultSuccess({ isError: true, result: "You've hit your usage limit", cost: 0, models: {} });
  const ended = ending(limited, [init()], { now: NOW });
  expect(ended.result.outcome === 'error' && ended.result.reason).toBe('usage_limit');
  expect(ended.result).not.toHaveProperty('resetsAt');
});

test('a thrown session whose message says the user hit a limit gives usage_limit', () => {
  const ended = ending(undefined, [init()], { now: NOW, thrown: { error: new Error(LIMIT) } });
  expect(ended.result).toMatchObject({ outcome: 'error', reason: 'usage_limit', resetsAt: '2026-10-28T14:20:00.000Z' });
  expect(ended.endReason).toBe('usage_limit');
});

test('any other is_error result stays a harness failure', () => {
  const other = resultSuccess({ isError: true, result: 'API Error: 500', cost: 0, models: {} });
  expect(summary(ending(other, [init()], { now: NOW }))).toEqual({
    said: 'the session failed: API Error: 500',
    outcome: 'error',
    reason: 'harness',
    endReason: 'failed',
    issues: [],
  });
});

const failure = (said: string, endReason = 'failed', reason = 'harness') => ({
  said,
  outcome: 'error',
  reason,
  endReason,
  issues: [],
});

test.each<[string, SDKResultMessage | undefined, ReturnType<typeof failure>]>([
  ['a success with no submission', resultSuccess(), failure('the session ended without submitting')],
  [
    'a success whose submission is unreadable',
    resultSuccess({ structured: 'done' }),
    failure('the submission is a string, not an envelope'),
  ],
  [
    'a success that reports no tokens, though it submitted',
    resultSuccess({ structured: done(SPEC), result: '', cost: 0, models: { [MODEL]: modelUsage({}, 0) } }),
    failure('the session reported no usage'),
  ],
  [
    'a success with no model usage at all, and a cost',
    resultSuccess({ structured: done(SPEC), cost: 0.01, models: {} }),
    failure('the session reported no usage'),
  ],
  [
    'error_max_turns',
    resultError('error_max_turns'),
    failure('budget exceeded: maxTurns 40', 'max_turns', 'budget_exceeded'),
  ],
  [
    'error_max_budget_usd',
    resultError('error_max_budget_usd'),
    failure('budget exceeded: maxUsd 2', 'max_budget_usd', 'budget_exceeded'),
  ],
  // Live run 1: the budget is named, and the SDK's own text kept after it.
  [
    'error_max_turns with the SDK text',
    resultError('error_max_turns', { errors: ['Reached maximum number of turns (40)'] }),
    failure('budget exceeded: maxTurns 40: Reached maximum number of turns (40)', 'max_turns', 'budget_exceeded'),
  ],
  [
    'error_max_budget_usd with the SDK text',
    resultError('error_max_budget_usd', { errors: ['Reached maximum budget ($2)', 'over'] }),
    failure('budget exceeded: maxUsd 2: Reached maximum budget ($2); over', 'max_budget_usd', 'budget_exceeded'),
  ],
  [
    'error_max_structured_output_retries',
    resultError('error_max_structured_output_retries', { errors: ['tasks: required', 'summary: too long'] }),
    failure('the output never matched its schema: tasks: required; summary: too long', 'max_structured_output_retries'),
  ],
  [
    'error_during_execution',
    resultError('error_during_execution', { errors: ['overloaded'] }),
    failure('the session failed during execution: overloaded'),
  ],
  [
    'error_during_execution with no errors',
    resultError('error_during_execution'),
    failure('the session failed during execution'),
  ],
  ['no result', undefined, failure('the session ended without a result')],
])('%s is error', (_, result, expected) => {
  expect(summary(ending(result))).toEqual(expected);
});

test.each<[string, unknown, boolean, string]>([
  ['an Error', new Error('spawn claude ENOENT'), false, 'claude-code: spawn claude ENOENT'],
  ['a string', 'stream closed', false, 'claude-code: stream closed'],
  ['null', null, false, 'claude-code: null'],
  ['undefined', undefined, false, 'claude-code: undefined'],
  ['an Error after an abort', new Error('Claude Code process aborted by user'), true, 'aborted'],
])('a session that threw %s is error with its message', (_, error, aborted, message) => {
  const ended = ending(undefined, [init()], { thrown: { error }, aborted });
  expect(summary(ended)).toEqual(failure(message, aborted ? 'aborted' : 'failed'));
});

test('an aborted session is error aborted, even when a result came', () => {
  expect(summary(ending(resultSuccess({ structured: done(SPEC) }), [init()], { aborted: true }))).toEqual(
    failure('aborted', 'aborted'),
  );
});

test('a session over its minutes is error budget_exceeded naming maxMinutes, though it was aborted and threw for it', () => {
  const thrown = { error: new Error('Claude Code process aborted by user') };
  expect(summary(ending(undefined, [init()], { thrown, aborted: true, overMinutes: true }))).toEqual(
    failure('budget exceeded: maxMinutes 10', 'max_minutes', 'budget_exceeded'),
  );
});

test("the session id is the init's, else the result's, else empty", () => {
  const result = resultSuccess({ structured: done(SPEC), sessionId: 'from-result' });
  expect([
    ending(result, [init({ sessionId: 'from-init' })]).result.sessionId,
    ending(result, []).result.sessionId,
    ending(undefined, []).result.sessionId,
  ]).toEqual(['from-init', 'from-result', '']);
});

test.each<[string, string | undefined, boolean]>([
  ['bedrock', 'bedrock', true],
  ['vertex', 'vertex', true],
  ['the first party', 'firstParty', false],
  ['no provider', undefined, false],
])("a result on %s is a cost estimate only where its provider's is", (_, provider, estimate) => {
  const result = resultSuccess({ structured: done(SPEC), models: { [MODEL]: modelUsage(SPENT, COST, provider) } });
  const ended = ending(result);
  expect({ raw: ended.result.raw, costEstimate: ended.costEstimate }).toEqual({
    raw: estimate ? { ...result, costEstimate: true } : result,
    costEstimate: estimate,
  });
});

test('a session that ends on the out-of-credits text is a model-scoped usage_limit, and a five_hour rejection is account-scoped', () => {
  const credits = "You're out of usage credits. Switch to another model, or manage usage credits, to continue.";
  const text = resultSuccess({ isError: true, result: credits, cost: 0, models: {} });
  const byText = ending(text, [init()], { now: NOW });
  expect(byText.result).toMatchObject({ reason: 'usage_limit', scope: 'model' });
  const session = resultSuccess({ isError: true, result: LIMIT, cost: 0, models: {} });
  const byType = ending(session, [init(), rateLimitEvent('rejected', 1_793_200_800, 'five_hour')], { now: NOW });
  expect(byType.result).toMatchObject({ reason: 'usage_limit', scope: 'account' });
  const unknown = ending(session, [init()], { now: NOW });
  expect(unknown.result).not.toHaveProperty('scope');
});
