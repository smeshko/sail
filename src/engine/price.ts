// An alias's price (ADW-600): the one wrapper that records a call's tokens at the price a model alias sets, in place of
// the figure its harness gives. It wraps any harness, so a repository's own adapter is priced too.
//
// The wrapper also owns the step's dollar cap. The inner harness prices its own session and would stop it at its own
// figure, so it is handed `UNCAPPED_USD`, and the wrapper counts the tokens at the price, warns at 80% of the request's
// `maxUsd`, and aborts the session once the cap is reached.
import type { Harness, HarnessEvent, HarnessRequest } from '../ports/harness';
import type { HarnessResult, Usage } from '../ports/types';
import type { ModelPrice } from './config';

/** The dollar cap the inner harness is handed: no session reaches it, and it is finite, which `claude-code`'s CLI needs. */
export const UNCAPPED_USD = 1_000_000;

export interface PricedTokens {
  input?: number | undefined;
  output?: number | undefined;
  cacheRead?: number | undefined;
  cacheWrite?: number | undefined;
}

/** The dollars `tokens` cost at `price`, to 6 decimals. A token count left out is 0. */
export function costOf(tokens: PricedTokens, price: ModelPrice): number {
  const dollars =
    ((tokens.input ?? 0) * price.input +
      (tokens.cacheRead ?? 0) * price.cacheRead +
      (tokens.cacheWrite ?? 0) * price.cacheWrite +
      (tokens.output ?? 0) * price.output) /
    1_000_000;
  return Math.round(dollars * 1e6) / 1e6;
}

/** The cost of a session's `usage` at `price`. */
const usageCost = (usage: Usage, price: ModelPrice): number =>
  costOf(
    {
      input: usage.inputTokens,
      output: usage.outputTokens,
      cacheRead: usage.cacheReadTokens,
      cacheWrite: usage.cacheWriteTokens,
    },
    price,
  );

/** `inner`, its sessions priced at `price` and its dollar cap counted at that price. */
export function pricedHarness(inner: Harness, price: ModelPrice): Harness {
  return {
    name: inner.name,
    capabilities: () => inner.capabilities(),
    ...(inner.forget === undefined ? {} : { forget: (session) => inner.forget?.(session) ?? Promise.resolve() }),
    async run(request: HarnessRequest): Promise<HarnessResult> {
      const limit = request.budget.maxUsd;
      const own = new AbortController();
      const callers = request.signal;
      const relay = () => own.abort();
      if (callers?.aborted === true) own.abort();
      else callers?.addEventListener('abort', relay, { once: true });
      let cut = false;
      let warned = false;
      const emit = (event: HarnessEvent) => request.onEvent?.(event);
      const onEvent = (event: HarnessEvent): void => {
        if ((event.type === 'budget:warning' || event.type === 'budget:exceeded') && event.budget === 'usd') return;
        if (event.type === 'usage:update') {
          const used = costOf(event.tokens, price);
          emit({ ...event, costUsdSoFar: used });
          if (cut) return;
          if (used >= limit) {
            cut = true;
            emit({ type: 'budget:exceeded', budget: 'usd', limit, used });
            own.abort();
          } else if (!warned && used >= limit * 0.8) {
            warned = true;
            emit({ type: 'budget:warning', budget: 'usd', limit, used });
          }
          return;
        }
        if (event.type === 'harness:session_end') {
          const usage = { ...event.usage, costUsd: usageCost(event.usage, price) };
          const reason = cut && event.outcome === 'error' ? 'budget_exceeded' : event.reason;
          emit({ ...event, usage, ...(reason === undefined ? {} : { reason }) });
          return;
        }
        emit(event);
      };
      try {
        const result = await inner.run({
          ...request,
          budget: { ...request.budget, maxUsd: UNCAPPED_USD },
          signal: own.signal,
          onEvent,
        });
        const usage = { ...result.usage, costUsd: usageCost(result.usage, price) };
        if (cut && result.outcome === 'error') {
          return { ...result, usage, reason: 'budget_exceeded', message: `budget exceeded: maxUsd ${limit}` };
        }
        return { ...result, usage };
      } finally {
        callers?.removeEventListener('abort', relay);
      }
    },
  };
}
