// Reads a Claude Code session's SDK messages as sail's harness events (D3, D4, D14). The SDK sends one assistant
// message per content block, and the messages of one turn share its `message.id`, each carrying usage that isn't final
// until the turn is over: so a turn's usage is the last one its messages carried, and its `usage:update` is emitted
// when the turn closes. A subagent's messages are no turns: their usage, kept by message id, counts in every update, and
// each one that changes the totals emits an update of its own. Cost is the price table's estimate until the result's own total replaces it. No partial message is asked for, and one that comes anyway
// emits nothing, so no chunk ever reaches the bus.
import type { SDKAssistantMessage, SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type { HarnessEvent } from '../../ports/harness';
import type { Usage } from '../../ports/types';
import { type TurnUsage, turnCost } from './pricing';
import type { Denial } from './tool-call';
import { resetsFromEpoch } from './usage-limit';

/** Token counts as a usage update carries them. */
interface Tokens {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface SessionReaderOptions {
  /** The adapter's name, which the session start reports. */
  readonly adapter: string;
  /** The model the request asked for: the session start's when the session reports none. */
  readonly model: string;
  /** Milliseconds, for a tool call's duration. */
  readonly now?: () => number;
  /**
   * What the session had spent before this request, when it resumes one: the SDK's result totals continue from what
   * the transcript saved, so the reader subtracts it and reports the request's own spend.
   */
  readonly resumedFrom?: Usage;
}

/** What a session has said so far. */
export interface ReaderState {
  readonly sessionId?: string;
  readonly model?: string;
  readonly turns: number;
  readonly toolCalls: number;
  readonly denials: number;
  /** Tokens over the closed turns and the subagent messages with their estimated cost, or the result's totals and cost once it has come. */
  readonly spent: Usage;
  /** The provider's text of every failure the session reported before its result, in order. */
  readonly failures: readonly string[];
  /** Set once the session met the usage limit, with the reset time the SDK gave when it did. */
  readonly limited?: { readonly resetsAt?: string; readonly rateLimitType?: string };
  /** Every event read or settled, in order. */
  readonly events: readonly HarnessEvent[];
}

export interface SessionReader {
  read(message: SDKMessage): HarnessEvent[];
  /** Closes the last turn, fails each tool still open, and gives the result's own usage update when there is one. */
  settle(result: SDKResultMessage | undefined): HarnessEvent[];
  state(): ReaderState;
  /**
   * Marks a tool call as denied, so its end says so and the session counts it. A denial given is held until the call's
   * result, and emitted as `permission:denied` just before its end, so it never precedes the call's start (D5).
   */
  markDenied(toolUseId: string, denial?: Denial): void;
}

const ZERO: Tokens = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

const tokensOf = (usage: TurnUsage): Tokens => ({
  input: usage.input_tokens ?? 0,
  cacheRead: usage.cache_read_input_tokens ?? 0,
  cacheWrite: usage.cache_creation_input_tokens ?? 0,
  output: usage.output_tokens ?? 0,
});

const add = (a: Tokens, b: Tokens): Tokens => ({
  input: a.input + b.input,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  output: a.output + b.output,
});

const usageOf = (tokens: Tokens, costUsd: number): Usage => ({
  inputTokens: tokens.input,
  cacheReadTokens: tokens.cacheRead,
  cacheWriteTokens: tokens.cacheWrite,
  outputTokens: tokens.output,
  costUsd,
});

/** A result's tokens: `modelUsage` summed over its models, which counts subagents' turns too. */
export function resultTokens(result: SDKResultMessage): Tokens {
  return Object.values(result.modelUsage).reduce<Tokens>(
    (sum, model) =>
      add(sum, {
        input: model.inputTokens,
        cacheRead: model.cacheReadInputTokens,
        cacheWrite: model.cacheCreationInputTokens,
        output: model.outputTokens,
      }),
    ZERO,
  );
}

/**
 * A resumed session's result totals less what it had spent before, each floored at 0. Tokens decide whether the
 * transcript saved any spend, since a wrapper may have priced the earlier cost at its own rate: totals whose tokens sum
 * below the earlier ones mean it saved none, and the totals are the request's own.
 */
function ownTotals(tokens: Tokens, costUsd: number, before: Usage | undefined): { tokens: Tokens; costUsd: number } {
  if (before === undefined) return { tokens, costUsd };
  const spentTokens =
    (before.inputTokens ?? 0) +
    (before.cacheReadTokens ?? 0) +
    (before.cacheWriteTokens ?? 0) +
    (before.outputTokens ?? 0);
  if (tokens.input + tokens.cacheRead + tokens.cacheWrite + tokens.output < spentTokens) return { tokens, costUsd };
  const less = (total: number, earlier: number | undefined) => Math.max(0, total - (earlier ?? 0));
  return {
    tokens: {
      input: less(tokens.input, before.inputTokens),
      cacheRead: less(tokens.cacheRead, before.cacheReadTokens),
      cacheWrite: less(tokens.cacheWrite, before.cacheWriteTokens),
      output: less(tokens.output, before.outputTokens),
    },
    costUsd: less(costUsd, before.costUsd),
  };
}

/** The text an assistant message carries, its text blocks joined. */
const textOf = (message: SDKAssistantMessage): string =>
  message.message.content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim();

/** The longest a tool's result runs on its `tool:end`. */
export const RESULT_LENGTH = 2000;

/** A tool result's content, as a user message carries it. */
type ToolResultContent = Extract<
  Exclude<Extract<SDKMessage, { type: 'user' }>['message']['content'], string>[number],
  { type: 'tool_result' }
>['content'];

/** The text a tool result carries, its text blocks joined and cut to `RESULT_LENGTH`. An image or other block adds none. */
function resultOf(content: ToolResultContent): string {
  const texts =
    typeof content === 'string'
      ? [content]
      : (content ?? []).flatMap((block) => (block.type === 'text' ? [block.text] : []));
  const found = texts.join('\n').trimEnd();
  return found.length > RESULT_LENGTH ? `${found.slice(0, RESULT_LENGTH)}…` : found;
}

export function createSessionReader(options: SessionReaderOptions): SessionReader {
  const now = () => options.now?.() ?? Date.now();
  const events: HarnessEvent[] = [];
  const failures: string[] = [];
  const open = new Map<string, number>();
  const denied = new Set<string>();
  let limited: { resetsAt?: string; rateLimitType?: string } | undefined;
  /** The denials not yet emitted, by call id. */
  const held = new Map<string, Denial>();
  let sessionId: string | undefined;
  let model: string | undefined;
  let turns = 0;
  let toolCalls = 0;
  let spent: Usage = usageOf(ZERO, 0);
  // The last usage each of the session's own turns carried, by message id. A tool's result can come between two
  // messages of one turn, since the CLI runs a tool while the model still writes, so a turn closed early is reopened by
  // its id's next message and its usage replaced, never added twice.
  const turnUsage = new Map<string, { usage: TurnUsage; model: string }>();
  let openTurn: string | undefined;
  // The last usage each subagent message carried, by message id, replaced by a later message of the same id. A
  // subagent's messages are no turns of the session, but their tokens count in every running total.
  const subUsage = new Map<string, { usage: TurnUsage; model: string }>();

  /** Tokens and estimated cost over every turn of the session and every subagent message so far. */
  const totals = (): { tokens: Tokens; cost: number } => {
    const all = [...turnUsage.values(), ...subUsage.values()];
    const tokens = all.reduce<Tokens>((sum, entry) => add(sum, tokensOf(entry.usage)), ZERO);
    const cost = Math.round(all.reduce((sum, entry) => sum + turnCost(entry.model, entry.usage), 0) * 1e7) / 1e7;
    return { tokens, cost };
  };

  const out = (found: HarnessEvent[]): HarnessEvent[] => {
    events.push(...found);
    return found;
  };

  /** Closes the open turn, giving the usage update of every turn so far. */
  const closeTurn = (): HarnessEvent[] => {
    if (openTurn === undefined) return [];
    openTurn = undefined;
    turns = turnUsage.size;
    const { tokens, cost } = totals();
    spent = usageOf(tokens, cost);
    return [{ type: 'usage:update', turn: turns, tokens, costUsdSoFar: cost }];
  };

  /** The held denial of `callId`, as its event, once. */
  const denialOf = (callId: string): HarnessEvent[] => {
    const denial = held.get(callId);
    if (denial === undefined) return [];
    held.delete(callId);
    return [{ type: 'permission:denied', callId, ...denial }];
  };

  const endTool = (callId: string, status: 'completed' | 'failed', result = ''): HarnessEvent[] => {
    const started = open.get(callId) ?? now();
    open.delete(callId);
    return [
      ...denialOf(callId),
      {
        type: 'tool:end',
        callId,
        status: denied.has(callId) ? 'denied' : status,
        durationMs: Math.max(0, now() - started),
        ...(result === '' ? {} : { result }),
      },
    ];
  };

  function assistant(message: SDKAssistantMessage): HarnessEvent[] {
    const found: HarnessEvent[] = [];
    // A subagent's messages are no turns of this session: their tokens count in the running totals, in an update that
    // opens no turn, numbered as the open turn whose tool call runs the subagent, and the result's modelUsage replaces
    // the estimate at the end.
    if (message.parent_tool_use_id !== null) {
      const before = totals();
      subUsage.set(message.message.id, {
        usage: message.message.usage,
        model: message.message.model || model || options.model,
      });
      const after = totals();
      if (JSON.stringify(after) !== JSON.stringify(before)) {
        spent = usageOf(after.tokens, after.cost);
        found.push({
          type: 'usage:update',
          turn: turns + 1,
          tokens: after.tokens,
          costUsdSoFar: after.cost,
        });
      }
    } else {
      if (openTurn !== undefined && openTurn !== message.message.id) found.push(...closeTurn());
      openTurn = message.message.id;
      turnUsage.set(openTurn, {
        usage: message.message.usage,
        model: message.message.model || model || options.model,
      });
    }
    if (message.error !== undefined) failures.push(textOf(message) || message.error);
    if (message.error === 'rate_limit') limited ??= {};
    for (const block of message.message.content) {
      switch (block.type) {
        case 'text':
          if (block.text !== '') found.push({ type: 'agent:message', text: block.text });
          break;
        case 'thinking':
          found.push({ type: 'agent:thinking', text: block.thinking });
          break;
        case 'redacted_thinking':
          found.push({ type: 'agent:thinking', text: '[redacted]' });
          break;
        case 'tool_use':
          toolCalls++;
          open.set(block.id, now());
          found.push({ type: 'tool:start', callId: block.id, tool: block.name, input: block.input });
          break;
      }
    }
    return found;
  }

  function user(message: Extract<SDKMessage, { type: 'user' }>): HarnessEvent[] {
    const { content } = message.message;
    if (typeof content === 'string') return [];
    const found: HarnessEvent[] = [];
    for (const block of content) {
      if (block.type !== 'tool_result' || !open.has(block.tool_use_id)) continue;
      if (message.parent_tool_use_id === null) found.push(...closeTurn());
      found.push(
        ...endTool(block.tool_use_id, block.is_error === true ? 'failed' : 'completed', resultOf(block.content)),
      );
    }
    return found;
  }

  return {
    read(message) {
      switch (message.type) {
        case 'system':
          if (message.subtype !== 'init' || sessionId !== undefined) return [];
          sessionId = message.session_id;
          model = message.model || options.model;
          return out([{ type: 'harness:session_start', adapter: options.adapter, sessionId, model }]);
        case 'assistant':
          return out(assistant(message));
        case 'user':
          return out(user(message));
        case 'auth_status':
          if (message.error !== undefined) failures.push(message.error);
          return [];
        case 'rate_limit_event': {
          const { status, resetsAt, rateLimitType } = message.rate_limit_info;
          if (status === 'rejected') {
            limited = {
              ...limited,
              ...(resetsAt === undefined ? {} : { resetsAt: resetsFromEpoch(resetsAt) }),
              ...(rateLimitType === undefined ? {} : { rateLimitType }),
            };
          } else {
            // Allowed again, as on overage or a new window: a later failure is not the limit's.
            limited = undefined;
          }
          return [];
        }
        default:
          return [];
      }
    },
    settle(result) {
      const found = closeTurn();
      for (const callId of [...open.keys()]) found.push(...endTool(callId, 'failed'));
      for (const callId of [...held.keys()]) found.push(...denialOf(callId));
      if (result !== undefined) {
        turns = Math.max(turns, result.num_turns);
        const own = ownTotals(resultTokens(result), result.total_cost_usd, options.resumedFrom);
        spent = usageOf(own.tokens, own.costUsd);
        found.push({
          type: 'usage:update',
          turn: Math.max(1, turns),
          tokens: own.tokens,
          costUsdSoFar: own.costUsd,
          providerTotal: true,
        });
      }
      return out(found);
    },
    state: () => ({
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(model === undefined ? {} : { model }),
      turns,
      toolCalls,
      denials: denied.size,
      spent,
      failures: [...failures],
      ...(limited === undefined ? {} : { limited }),
      events: [...events],
    }),
    markDenied(toolUseId, denial) {
      denied.add(toolUseId);
      if (denial !== undefined) held.set(toolUseId, denial);
    },
  };
}
