// estimate(): what a comparison is expected to cost.
import { expect, test } from 'bun:test';
import { estimate } from '../../src/cli/estimate';

test('estimate: A is the mean recorded cost times n per call, B is re-priced by the token ratio, null when unlisted or without tokens, A when the model is unchanged', () => {
  const tokens = { input: 1_000_000, cacheRead: 0, cacheWrite: 0, output: 0 };
  const recorded = [
    { costUsd: 4, tokens },
    { costUsd: 4, tokens },
  ];
  const opus = { model: 'claude-opus-5-5' };
  const sonnet = { model: 'claude-sonnet-5-5' };
  // 1M input tokens cost $4 at opus and $2 at sonnet: B is half of A.
  expect(estimate(recorded, 3, opus, sonnet)).toEqual({ a: 24, b: 12 });
  expect(estimate(recorded, 3, opus, { model: 'mystery-model' })).toEqual({ a: 24, b: null });
  expect(estimate([{ costUsd: 4 }], 2, opus, sonnet)).toEqual({ a: 8, b: null });
  expect(estimate(recorded, 3, opus, opus)).toEqual({ a: 24, b: 24 });
});
