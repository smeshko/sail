// The fake Harness: answers scripted per call key and try, keeping no state, so a resume, a parallel call or a new
// process gets the same answer (D2). An `error` answer may name its `reason` and, for `usage_limit`, `resetsAt`. It writes an answer's files into `$STAGE_OUT`, honours `maxTurns`, `maxUsd`,
// `maxMinutes` and an abort, and never rejects. As `claude-code` does, it refuses a `maxUsd` of 0 before any session
// starts, and it ends a session once a turn before its last
// has spent `maxUsd`, so a session's last turn may pass it, and it ends a scripted delay at `maxMinutes`. It never
// checks `output` against the schema: invalid output is scripted as a `done` answer whose
// output doesn't conform, which the agent kind rejects. Every session that starts ends once, with its id, the turns it
// ran and what it spent. A done answer's `after` keys gate submission on its run's journal.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { JOURNAL_FILE, readJournal } from '../../engine/journal';
import type { Harness, HarnessEvent, HarnessRequest } from '../../ports/harness';
import { HarnessFailure, type HarnessResult, Usage } from '../../ports/types';

const messages = z.array(z.string()).optional();
const turns = z.number().int().min(1).optional();

/** One scripted answer: what the session submits or ends with, and what it emits on the way. */
const ScriptedAnswer = z.discriminatedUnion('outcome', [
  z.object({
    outcome: z.literal('done'),
    output: z.unknown(),
    /** What the session submits when its request is the memory prompt: `{ entry }`. Left out, `{ entry: null }`. */
    memory: z.unknown().optional(),
    /** What the memory prompt spends, in place of nothing. */
    memoryUsage: Usage.optional(),
    /** File name → text, written into `$STAGE_OUT`. */
    files: z.record(z.string(), z.string()).optional(),
    messages,
    turns,
    usage: Usage.optional(),
    /** What the session spends when the request resumes one, in place of `usage`. */
    resumedUsage: Usage.optional(),
    delayMs: z.number().int().min(0).optional(),
    after: z.array(z.string().min(1)).optional(),
  }),
  z.object({
    outcome: z.literal('blocked'),
    reason: z.string().min(1),
    messages,
    turns,
    usage: Usage.optional(),
    resumedUsage: Usage.optional(),
  }),
  z.object({
    outcome: z.literal('error'),
    message: z.string().min(1),
    reason: HarnessFailure.optional(),
    resetsAt: z.iso.datetime().optional(),
    scope: z.enum(['model', 'account']).optional(),
  }),
]);
export type ScriptedAnswer = z.infer<typeof ScriptedAnswer>;

/** A call key (`spec#2`) or a stage key (`spec`, `publish/describe`) → its answers by try. The last one repeats. */
export const HarnessScript = z.record(z.string(), z.array(ScriptedAnswer).min(1));
export type HarnessScript = z.infer<typeof HarnessScript>;

export interface FakeHarnessOptions {
  /** The script, or the path of a JSON file holding it, read on every run. */
  readonly script: string | HarnessScript;
}

/** Waits `ms`, or until `signal` aborts, and leaves no timer or listener behind. True when it aborted. */
async function wait(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  try {
    await sleep(ms, undefined, signal === undefined ? {} : { signal });
    return false;
  } catch {
    return true;
  }
}

/** The nearest run directory, including call, step and later-try directories below it. */
function runDirAbove(stageOut: string | undefined): string | undefined {
  if (stageOut === undefined) return undefined;
  let dir = resolve(stageOut);
  while (true) {
    if (existsSync(resolve(dir, JOURNAL_FILE))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** A journal being written may not be readable yet. */
function journaledKeys(runDir: string): Set<string> {
  try {
    return new Set(readJournal(runDir).entries.map((entry) => entry.key));
  } catch {
    return new Set();
  }
}

/** `spec#1` gives `fake-session-spec-1`, as in the golden run, and a later try adds `-try-<n>`. */
const sessionIdOf = (request: HarnessRequest): string =>
  `fake-session-${request.key.replaceAll(/[#/]/g, '-')}${request.try > 1 ? `-try-${request.try}` : ''}`;

/**
 * What a session scripted to spend `usage` over `wanted` turns has spent after `turn` of them: the golden run's shape,
 * spread evenly, with whole token counts.
 */
function spentBy(usage: Usage, turn: number, wanted: number): Usage {
  const spent: Usage = { costUsd: (usage.costUsd * turn) / wanted };
  for (const key of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'] as const) {
    const count = usage[key];
    if (count !== undefined) spent[key] = Math.round((count * turn) / wanted);
  }
  return spent;
}

/** How far a session has got, so a failure it didn't foresee can still report what it spent and end it. */
interface Progress {
  started: boolean;
  ended: boolean;
  spent: Usage;
  /** The turns it has run. */
  turns: number;
  /** The messages it has sent. */
  said: string[];
}

/** What a session's messages make of its transcript. */
const transcriptOf = (messages: readonly string[]): string => messages.map((text) => `assistant: ${text}`).join('\n');

/** The end of a session that got as far as `progress`. */
const endOf = (
  sessionId: string,
  outcome: HarnessResult['outcome'],
  reason: string,
  progress: Progress,
): HarnessEvent => ({
  type: 'harness:session_end',
  sessionId,
  outcome,
  reason,
  turns: progress.turns,
  toolCalls: 0,
  denials: 0,
  usage: progress.spent,
});

/** Where each of `files` lands in `out`, or the first name that would land outside it. */
export function placeFiles(
  out: string,
  files: Record<string, string>,
): { paths: [string, string][] } | { outside: string } {
  const paths: [string, string][] = [];
  for (const [name, text] of Object.entries(files)) {
    const path = resolve(out, name);
    const inside = relative(out, path);
    if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) return { outside: name };
    paths.push([path, text]);
  }
  return { paths };
}

export function createFakeHarness(options: FakeHarnessOptions): Harness {
  /** The script, read afresh when it is a path, or why it can't be read. */
  const load = (): HarnessScript | string => {
    const { script } = options;
    try {
      return HarnessScript.parse(typeof script === 'string' ? JSON.parse(readFileSync(script, 'utf8')) : script);
    } catch (error) {
      return `fake harness: ${typeof script === 'string' ? `${script}: ` : ''}${(error as Error).message}`;
    }
  };

  async function session(request: HarnessRequest, sessionId: string, progress: Progress): Promise<HarnessResult> {
    const fail = (
      message: string,
      raw: HarnessResult['raw'] = null,
      reason?: HarnessFailure,
      resetsAt?: string,
      scope?: 'model' | 'account',
    ): HarnessResult => ({
      outcome: 'error',
      message,
      ...(reason === undefined ? {} : { reason }),
      ...(resetsAt === undefined ? {} : { resetsAt }),
      ...(scope === undefined ? {} : { scope }),
      sessionId,
      usage: progress.spent,
      transcript: transcriptOf(progress.said),
      raw,
    });
    if (request.signal?.aborted) return fail('aborted');
    if (!(request.budget.maxUsd > 0)) {
      return fail('fake harness: maxUsd must be more than 0, as claude-code refuses --max-budget-usd 0');
    }
    const script = load();
    if (typeof script === 'string') return fail(script);
    const answersFor = (key: string) => (Object.hasOwn(script, key) ? script[key] : undefined);
    const answers = answersFor(request.key) ?? answersFor(request.key.replace(/#\d+/, ''));
    const answer = answers?.[Math.min(request.try, answers.length) - 1];
    if (answer === undefined) return fail(`fake harness: nothing scripted for ${request.key}`);

    const emit = (event: HarnessEvent) => request.onEvent?.(event);
    const end = (result: HarnessResult, reason: string): HarnessResult => {
      progress.ended = true;
      emit(endOf(sessionId, result.outcome, reason, progress));
      return result;
    };
    /** Fails with what the session has spent so far, so a failure after turns still counts their cost. */
    const failed = (
      message: string,
      reason?: HarnessFailure,
      resetsAt?: string,
      scope?: 'model' | 'account',
    ): HarnessResult => {
      emit({ type: 'error:harness', message });
      return end(fail(message, answer, reason, resetsAt, scope), reason ?? 'failed');
    };

    // An abort can come from anything the session awaits or calls back into: a scripted delay, or the caller's onEvent.
    // So the signal is checked after every event, and the session goes no further once it is aborted.
    const stopped = () => request.signal?.aborted === true;

    progress.started = true;
    emit({ type: 'harness:session_start', adapter: 'fake', sessionId, model: request.model });
    if (stopped()) return failed('aborted');
    if (request.memoryPrompt === true) {
      // The memory prompt is one turn that spends nothing and writes nothing: it submits the scripted `memory`.
      progress.turns = 1;
      const memory = answer.outcome === 'done' && answer.memory !== undefined ? answer.memory : { entry: null };
      const spent = (answer.outcome === 'done' ? answer.memoryUsage : undefined) ?? { costUsd: 0 };
      progress.spent = spent;
      const kept = { sessionId, usage: spent, transcript: '', raw: answer };
      return end({ outcome: 'done', output: memory, ...kept }, 'submitted');
    }
    if (answer.outcome === 'error') return failed(answer.message, answer.reason, answer.resetsAt, answer.scope);

    for (const text of answer.messages ?? []) {
      progress.said.push(text);
      emit({ type: 'agent:message', text });
      if (stopped()) return failed('aborted');
    }
    const usage = (request.resume === undefined ? answer.usage : (answer.resumedUsage ?? answer.usage)) ?? {
      costUsd: 0,
    };
    const wanted = answer.turns ?? 1;
    const { maxTurns, maxUsd, maxMinutes } = request.budget;
    /** Ends the session over one of its budgets. */
    const exceeded = (budget: 'turns' | 'usd' | 'minutes', limit: number, used: number) => {
      emit({ type: 'budget:exceeded', budget, limit, used });
      const name = { turns: 'maxTurns', usd: 'maxUsd', minutes: 'maxMinutes' }[budget];
      return failed(`budget exceeded: ${name} ${limit}`, 'budget_exceeded');
    };
    for (let turn = 1; turn <= Math.min(wanted, maxTurns); turn++) {
      const soFar = spentBy(usage, turn, wanted);
      progress.spent = soFar;
      progress.turns = turn;
      emit({
        type: 'usage:update',
        turn,
        tokens: {
          input: soFar.inputTokens ?? 0,
          cacheRead: soFar.cacheReadTokens ?? 0,
          cacheWrite: soFar.cacheWriteTokens ?? 0,
          output: soFar.outputTokens ?? 0,
        },
        costUsdSoFar: soFar.costUsd,
      });
      if (stopped()) return failed('aborted');
      if (turn < wanted && soFar.costUsd >= maxUsd) return exceeded('usd', maxUsd, soFar.costUsd);
    }
    if (wanted > maxTurns) return exceeded('turns', maxTurns, progress.turns);
    // Every turn ran, so all of it is spent, exactly as scripted.
    progress.spent = usage;

    const waitStarted = performance.now();
    if (answer.outcome === 'done' && answer.delayMs !== undefined) {
      const allowed = maxMinutes * 60_000;
      if (await wait(Math.min(answer.delayMs, allowed), request.signal)) return failed('aborted');
      if (answer.delayMs > allowed) return exceeded('minutes', maxMinutes, maxMinutes);
    }
    if (answer.outcome === 'done' && answer.after !== undefined && answer.after.length > 0) {
      const runDir = runDirAbove(request.env.STAGE_OUT);
      if (runDir === undefined) return failed('fake harness: after needs a run directory above STAGE_OUT');
      while (true) {
        if (stopped()) return failed('aborted');
        const remaining = maxMinutes * 60_000 - (performance.now() - waitStarted);
        if (remaining <= 0) return exceeded('minutes', maxMinutes, maxMinutes);
        const keys = journaledKeys(runDir);
        if (answer.after.every((key) => keys.has(key))) break;
        if (await wait(Math.min(10, remaining), request.signal)) return failed('aborted');
      }
    }
    if (answer.outcome === 'done' && answer.files !== undefined) {
      const out = request.env.STAGE_OUT;
      if (out === undefined) return failed('fake harness: files need STAGE_OUT');
      const placed = placeFiles(out, answer.files);
      if ('outside' in placed) return failed(`fake harness: ${placed.outside} is outside STAGE_OUT`);
      for (const [path, text] of placed.paths) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
      }
    }

    const kept = { sessionId, usage, transcript: transcriptOf(progress.said), raw: answer };
    return answer.outcome === 'done'
      ? end({ outcome: 'done', output: answer.output, ...kept }, 'submitted')
      : end({ outcome: 'blocked', reason: answer.reason, ...kept }, 'blocked');
  }

  return {
    name: 'fake',
    async run(request) {
      const sessionId = request.resume?.sessionId ?? sessionIdOf(request);
      const progress: Progress = { started: false, ended: false, spent: { costUsd: 0 }, turns: 0, said: [] };
      try {
        return await session(request, sessionId, progress);
      } catch (error) {
        // A harness never rejects (ADR-0008): a file that can't be written, or an onEvent that throws, is an error. It
        // carries what the session spent, and a session that started still ends, unless its onEvent won't listen.
        // Whatever was thrown, an Error or not, null and undefined included.
        const message = `fake harness: ${error instanceof Error ? error.message : String(error)}`;
        if (progress.started && !progress.ended) {
          try {
            request.onEvent?.({ type: 'error:harness', message });
            request.onEvent?.(endOf(sessionId, 'error', 'failed', progress));
          } catch {
            // An onEvent that throws hears no more.
          }
        }
        const transcript = transcriptOf(progress.said);
        return { outcome: 'error', message, sessionId, usage: progress.spent, transcript, raw: null };
      }
    },
    capabilities: () => ({
      structuredOutput: true,
      permissions: false,
      usage: true,
      abort: true,
      budgets: ['turns', 'usd', 'minutes'],
      resume: true,
    }),
  };
}
