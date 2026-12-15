// What a comparison is expected to cost, from what the recorded calls cost and the listed prices of the two models. It
// lives with the CLI: the prices are the Claude adapter's, which the engine never imports.
import { listedPrice, type TurnUsage, turnCost } from '../adapters/claude-code/pricing';

export interface RecordedSpend {
  costUsd: number;
  tokens?: { input: number; cacheRead: number; cacheWrite: number; output: number };
}

const costAt = (model: string, t: NonNullable<RecordedSpend['tokens']>): number =>
  turnCost(model, {
    input_tokens: t.input,
    cache_read_input_tokens: t.cacheRead,
    cache_creation_input_tokens: t.cacheWrite,
    output_tokens: t.output,
  } as TurnUsage);

/**
 * What a comparison is expected to cost: side A is the recorded calls' cost times `n` trials each; side B is that scaled
 * by what the recorded tokens cost at B's listed price over A's, when B changes the model, both are listed and every
 * call has its tokens, else `null`. A model B leaves as it is costs what A does.
 */
export function estimate(
  recorded: readonly RecordedSpend[],
  n: number,
  a: { model: string },
  b: { model: string },
): { a: number; b: number | null } {
  const sideA = recorded.reduce((sum, call) => sum + call.costUsd, 0) * n;
  if (a.model === b.model) return { a: sideA, b: sideA };
  if (listedPrice(a.model) === undefined || listedPrice(b.model) === undefined) return { a: sideA, b: null };
  let atA = 0;
  let atB = 0;
  for (const call of recorded) {
    if (call.tokens === undefined) return { a: sideA, b: null };
    atA += costAt(a.model, call.tokens);
    atB += costAt(b.model, call.tokens);
  }
  return { a: sideA, b: atA === 0 ? null : sideA * (atB / atA) };
}
