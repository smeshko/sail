// The claude-code Harness: one isolated Agent SDK `query()` session per request. The session gets the step's model,
// the workspace, the paths its preamble names (D23), which end its prompt, the submission envelope and the turn and
// dollar budgets, and none of the user's own Claude Code settings, skills, memory or MCP servers (D8). Its messages
// become events as they come, every session that started ends once, and every failure, an abort included, is the
// `error` outcome: run() never rejects. A request that is `resumable` is written to disk, a later one `resume`s it and
// reports only its own spend, and `forget()` deletes its transcript.
//
// Every tool call passes the gate first (7.3 D1): its PreToolUse hook asks the permission engine, and canUseTool denies
// whatever still reaches it. The session is offered only the tools its step can use (D2). The CLI scrubs the provider's
// credentials from the Bash tool's environment (D3), returns that tool to the workspace after each command (D4), and
// runs it under bash, the shell decide() reads. Each SDK message also goes to the request's onRaw as it comes, for a recording (11.3 D3). The Claude Code process leads a process group of its own, and run() returns only once that group is gone (D7). A session sail cuts short, by its minutes or an aborted request, is interrupted first so the SDK's result records its cost, and aborted after INTERRUPT_GRACE_MS without one.
import type { Options, SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { allowlisted } from '../../engine/env-allowlist';
import { GIT_CEILING } from '../../engine/git-env';
import { deniedCommands } from '../../engine/permissions/guide';
import { SESSION_ENV_FILE, SHIMS_DIR, shimsFirst } from '../../engine/shims';
import type { Env } from '../../ports/adapter';
import type { Harness, HarnessEvent, HarnessRequest } from '../../ports/harness';
import type { HarnessCapabilities, HarnessResult } from '../../ports/types';
import { type BudgetTimers, createBudgetWatch } from './budget';
import { createGate } from './gate';
import { createSessionReader, type SessionReader } from './messages';
import { createSpawner } from './process';
import { toHarnessResult } from './result';
import { SUBMIT_CONTRACT, submissionEnvelope } from './submission';
import { type Denial, sessionTools } from './tool-call';
import { renderTranscript } from './transcript';

/** What the harness calls to start a session: the SDK's `query()`, or a test's stand-in. */
export type QueryFunction = (params: {
  prompt: string;
  options: Options;
}) => AsyncIterable<SDKMessage> & { interrupt?: () => Promise<unknown> };

/** How long a cut session is given to send its result before its controller is aborted. */
export const INTERRUPT_GRACE_MS = 10_000;

export interface ClaudeCodeHarnessOptions {
  /** The adapter context's environment, which the session's is picked from. */
  readonly env: Env;
  readonly query?: QueryFunction;
  /** Milliseconds, for tool durations and the minutes a session has used. */
  readonly now?: () => number;
  /** The timers the minute budget runs on: the system's when left out (D14). */
  readonly timers?: BudgetTimers;
  /** Deletes a session's transcript: the SDK's `deleteSession`, or a test's stand-in. */
  readonly deleteSession?: (sessionId: string, options: { dir: string }) => Promise<void>;
}

/** Hands `message` to the request's onRaw, if it has one: a recorder's trouble never changes the session. */
function tap(request: HarnessRequest, message: SDKMessage): void {
  try {
    request.onRaw?.(message);
  } catch {
    // A recording that fails is not a reason to fail the session.
  }
}

const SYSTEM_TIMERS: BudgetTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * The switches every session runs with, which nothing else in its environment overrides. The CLI runs the Bash tool
 * under zsh when it finds one, but decide() reads commands as bash, and the two differ (zsh's `>!` writes its next
 * word), so the shell is bash. Background tasks are off, as a background command is denied anyway (D8).
 */
const SWITCHES: Readonly<Record<string, string>> = {
  CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
  CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1',
  CLAUDE_CODE_SHELL: '/bin/bash',
  SHELL: '/bin/bash',
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
};

/** What the CLI sends in place of a subscription's OAuth token, so a session that has the token bills the API instead. */
const OUTRANKS_OAUTH: ReadonlySet<string> = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']);

/**
 * The session's environment: the allowlisted names of `env`, with the shims folder (a `mktemp` that uses `$TMPDIR`)
 * first on `PATH`, the preamble, which wins a clash, then the switches and sail's env file. The Bash tool's shell is a
 * login shell whose profile reorders `PATH` (macOS's path_helper puts `/usr/bin` first), so `CLAUDE_ENV_FILE` names the
 * file that puts the shims folder, `SAIL_SHIMS`, first again before each command. With an OAuth token, the session
 * stays on the subscription: it doesn't see what would outrank the token.
 */
export function sessionEnv(preamble: Readonly<Record<string, string>>, env: Env): Record<string, string> {
  const subscribed = (env.CLAUDE_CODE_OAUTH_TOKEN ?? '') !== '';
  const picked = Object.entries(env).filter(
    (entry): entry is [string, string] =>
      entry[1] !== undefined && allowlisted(entry[0]) && !(subscribed && OUTRANKS_OAUTH.has(entry[0])),
  );
  const inherited = Object.fromEntries(picked);
  return {
    ...inherited,
    CLAUDE_AGENT_SDK_CLIENT_APP: 'sail',
    ...preamble,
    PATH: shimsFirst(inherited.PATH),
    ...SWITCHES,
    SAIL_SHIMS: SHIMS_DIR,
    CLAUDE_ENV_FILE: SESSION_ENV_FILE,
  };
}

/** Whether `request`'s session is offered the Bash tool. */
const hasBash = (request: HarnessRequest) => sessionTools(request.permissions).tools.includes('Bash');

/**
 * The text appended to the preset system prompt: how a step handles files and commands, how it submits, then the
 * repository's conventions. It is the same for every call whose session has the same tools and conventions, whatever its run, stage, call or try, so sessions share it
 * in the prompt cache: the call's own values end the prompt the session is sent instead (sessionPrompt()). It holds no
 * system file: `append` puts that after this text in the preset's append, `replace` puts it before this text in a plain
 * string (systemPromptOf()).
 */
export function appendedSystemPrompt(request: HarnessRequest): string {
  return systemText(
    stepGuide(hasBash(request), (request.env.TMPDIR ?? '') !== ''),
    SUBMIT_CONTRACT,
    request.conventions,
  );
}

/**
 * The session's system text split by where the step's system file puts it: `own` is what replaces the harness's own
 * prompt, `appended` what follows it. In `replace` the file is `own` and sail's text is `appended`; in `append` the file
 * goes after sail's text, which stays an unchanged prefix; with no file there is `appended` alone. Both harnesses use it.
 */
export function systemParts(sailText: string, system?: HarnessRequest['system']): { own?: string; appended: string } {
  if (system === undefined) return { appended: sailText };
  const text = system.text.trim();
  return system.mode === 'replace' ? { own: text, appended: sailText } : { appended: `${sailText}\n\n${text}` };
}

/**
 * The session's system prompt: the `claude_code` preset with sail's text appended, and the step's system file after it in
 * `append` mode. In `replace` mode, a plain string with no preset: the file, then sail's text.
 */
function systemPromptOf(request: HarnessRequest): NonNullable<Options['systemPrompt']> {
  const { own, appended } = systemParts(appendedSystemPrompt(request), request.system);
  return own === undefined ? { type: 'preset', preset: 'claude_code', append: appended } : `${own}\n\n${appended}`;
}

/** The system text both harnesses build: `guide`, `contract`, then the conventions, when they hold anything. */
export function systemText(guide: string, contract: string, conventions?: string): string {
  const base = [guide, '', contract].join('\n');
  return conventions === undefined || conventions.trim() === '' ? base : `${base}\n\n${conventions.trimEnd()}`;
}

/**
 * The section of the system prompt on files and commands, the same text for any harness and any call: it names
 * variables and never a value. `hasShell` is whether the session is offered a shell, `hasScratch` whether its try has
 * a scratch folder. A session with a shell is also told the commands its permissions deny.
 */
export function stepGuide(hasShell: boolean, hasScratch: boolean): string {
  const variables = hasShell
    ? [
        'Your working directory is the workspace, `$WORKSPACE`. Your prompt ends with a "Where you work" section, which',
        'gives the value of each environment variable a prompt names: the same values are in your environment.',
      ]
    : [
        'Your working directory is the workspace, `$WORKSPACE`. Your prompt ends with a "Where you work" section, which',
        "gives the value of each environment variable a prompt names. You have no shell, so you can't read them from",
        'your environment.',
      ];
  const temporary =
    hasShell && hasScratch
      ? [
          '',
          [
            'A temporary file goes in `$TMPDIR`, which is removed when the step ends. Run `mktemp` (or `mktemp -d`) in one',
            'command and use the path it prints in the next, or name the file yourself: `mktemp "$TMPDIR/name.XXXXXX"` or',
            '`"$TMPDIR/name"`. A command that writes to a variable set from `$(mktemp)`, as in',
            '`f=$(mktemp); echo ok > "$f"`, is denied: its path can\'t be read before it runs.',
          ].join(' '),
        ]
      : [];
  return [
    '## Files and commands',
    '',
    ...variables,
    '',
    'A file the step produces goes straight into `$STAGE_OUT` under its own name, as `$STAGE_OUT/<name>`, not into a',
    'directory below it.',
    ...temporary,
    ...(hasShell ? ['', deniedCommands()] : []),
  ].join('\n');
}

/**
 * The call's own values, the same text for any harness: the workspace's path and a line for every preamble variable.
 * The git ceiling is the session's environment alone: no prompt names it, and it may hold the caller's own value.
 * A session without a shell can't read its environment: a prompt that names `$STAGE_OUT` resolves only through the
 * values given here (D23). A session with one has them in its environment too (D16).
 */
export function whereYouWork(request: HarnessRequest, hasShell: boolean): string {
  const variables = Object.entries(request.env)
    .filter(([name]) => name !== GIT_CEILING)
    .map(([name, value]) => `- \`$${name}\`: ${value}`);
  const shell = hasShell
    ? [
        `Your working directory is the workspace, ${request.cwd}. Where a prompt names one of these environment`,
        'variables, it means the value given: the same values are in your environment.',
      ]
    : [
        `Your working directory is the workspace, ${request.cwd}. You have no shell, so you can't read environment`,
        'variables: where a prompt names one of these, it means the value given.',
      ];
  return ['## Where you work', '', ...shell, '', ...variables].join('\n');
}

/**
 * The prompt a session is sent: the engine's text, then the call's own values. They come last because they differ
 * for every call, and whatever follows them could be read from the prompt cache by no other session.
 */
export function sessionPrompt(request: HarnessRequest, hasShell: boolean): string {
  return `${request.prompt.trimEnd()}\n\n${whereYouWork(request, hasShell)}\n`;
}

/** The SDK options of `request`'s session, with a controller of its own and the gate. */
export function sessionOptions(
  request: HarnessRequest,
  env: Env,
  onDenied?: (toolUseId: string, denial: Denial) => void,
): Options & { abortController: AbortController } {
  const stageDirs = [request.env.STAGE_IN, request.env.STAGE_OUT, request.env.TMPDIR].filter(
    (dir): dir is string => dir !== undefined && dir !== '',
  );
  const gate = createGate({
    permissions: request.permissions,
    // An empty root makes decide() deny, never allow (7.1 D4).
    ctx: {
      worktree: request.cwd,
      stageOut: request.env.STAGE_OUT ?? '',
      stageIn: request.env.STAGE_IN ?? '',
      // The try's scratch folder: no region when the request names none.
      ...(request.env.TMPDIR ? { scratch: request.env.TMPDIR } : {}),
      env: request.env,
    },
    ...(onDenied === undefined ? {} : { onDenied }),
  });
  return {
    abortController: new AbortController(),
    cwd: request.cwd,
    model: request.model,
    ...(request.effort === undefined ? {} : { effort: request.effort }),
    env: sessionEnv(request.env, env),
    additionalDirectories: [...new Set(stageDirs)],
    settingSources: [],
    settings: { autoMemoryEnabled: false },
    skills: [],
    strictMcpConfig: true,
    mcpServers: {},
    // A session a later request may resume is written to disk; any other leaves nothing behind.
    persistSession: request.resumable === true || request.resume !== undefined,
    ...(request.resume === undefined ? {} : { resume: request.resume.sessionId }),
    includePartialMessages: false,
    // Adaptive is the default; summarized display makes a thinking block carry its text, which the dashboard's timeline
    // shows, where the default omits it.
    thinking: { type: 'adaptive', display: 'summarized' },
    ...sessionTools(request.permissions),
    permissionMode: 'default',
    hooks: { PreToolUse: [{ hooks: [gate.preToolUse] }] },
    canUseTool: gate.canUseTool,
    outputFormat: { type: 'json_schema', schema: submissionEnvelope(request.outputSchema) },
    systemPrompt: systemPromptOf(request),
    maxTurns: request.budget.maxTurns,
    maxBudgetUsd: request.budget.maxUsd,
  };
}

const CAPABILITIES: HarnessCapabilities = {
  structuredOutput: true,
  permissions: true,
  usage: true,
  abort: true,
  budgets: ['turns', 'usd', 'minutes'],
  resume: true,
};

/** How far a session got: what it said, whether its onEvent still listens, and whether it started and ended. */
interface Progress {
  readonly said: HarnessEvent[];
  deaf: boolean;
  /** `query()` was called, so the session ends with a `harness:session_end` (D21). */
  started: boolean;
  ended: boolean;
  /** Cuts the running session short: set by session(), so a request's abort goes through its interrupt first. */
  cut?: () => void;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function createClaudeCodeHarness(options: ClaudeCodeHarnessOptions): Harness {
  async function session(
    request: HarnessRequest,
    reader: SessionReader,
    sessionAt: Options & { abortController: AbortController },
    progress: Progress,
  ): Promise<HarnessResult> {
    const { said } = progress;
    /** Emits `event`; an onEvent that throws hears no more, and its throw ends the session. */
    const emit = (event: HarnessEvent): void => {
      said.push(event);
      if (progress.deaf) return;
      try {
        request.onEvent?.(event);
      } catch (error) {
        progress.deaf = true;
        throw error;
      }
    };
    const stopped = () => request.signal?.aborted === true;
    const abort = () => {
      waitingForResult = false;
      sessionAt.abortController.abort();
    };

    let result: SDKResultMessage | undefined;
    let thrown: { error: unknown } | undefined;
    let overMinutes = false;
    let running: ReturnType<QueryFunction> | undefined;
    let cutDone = false;
    // Set while a cut session is given INTERRUPT_GRACE_MS to send its result.
    let waitingForResult = false;
    let grace: unknown;
    const timers = options.timers ?? SYSTEM_TIMERS;
    // A session sail cuts is interrupted first, so the SDK sends the result that holds its exact cost; the controller
    // aborts when that doesn't come in time, or at once when the query can't be interrupted.
    const cut = () => {
      if (cutDone) return;
      cutDone = true;
      const interrupt = running?.interrupt?.bind(running);
      if (interrupt === undefined) {
        abort();
        return;
      }
      waitingForResult = true;
      grace = timers.set(abort, INTERRUPT_GRACE_MS);
      try {
        interrupt().catch(abort);
      } catch {
        abort();
      }
    };
    progress.cut = cut;
    const quietly = (event: HarnessEvent) => {
      try {
        emit(event);
      } catch (error) {
        thrown ??= { error };
      }
    };
    const watch = createBudgetWatch({
      budget: request.budget,
      timers,
      now: () => options.now?.() ?? Date.now(),
      emit: quietly,
      onOverMinutes: () => {
        overMinutes = true;
        cut();
      },
    });
    try {
      progress.started = true;
      watch.start();
      // The SDK is imported by the first session, not with the CLI: it is most of what a sail process would load at
      // start, and only an agent step needs it.
      const query = options.query ?? (await import('@anthropic-ai/claude-agent-sdk')).query;
      running = query({ prompt: sessionPrompt(request, hasBash(request)), options: sessionAt });
      for await (const message of running) {
        tap(request, message);
        for (const event of reader.read(message)) emit(event);
        watch.turn(reader.state().turns);
        if (message.type === 'result') result = message;
        if (waitingForResult ? result !== undefined : stopped()) break;
      }
    } catch (error) {
      // After an error result the SDK throws, restating it as "Claude Code returned an error result: …". The result,
      // already read, says more: a budget's name, its subtype. A throw from onEvent fails the session all the same.
      if (result?.is_error !== true || progress.deaf) thrown = { error };
      sessionAt.abortController.abort();
    } finally {
      // The loop is over, so an abort from here on has nothing to cut.
      cutDone = true;
      watch.stop();
      if (grace !== undefined) timers.clear(grace);
    }

    for (const event of reader.settle(result)) quietly(event);
    const state = reader.state();
    // Budget events go out before the error and the end (D12).
    watch.turn(state.turns);
    if (result !== undefined) {
      const over =
        result.subtype === 'error_max_turns' ? 'turns' : result.subtype === 'error_max_budget_usd' ? 'usd' : undefined;
      watch.settle({ usd: state.spent.costUsd, turns: result.num_turns, over });
    }
    const ended = toHarnessResult({
      result,
      reader: state,
      budget: request.budget,
      aborted: stopped(),
      overMinutes,
      ...(options.now === undefined ? {} : { now: new Date(options.now()) }),
      ...(thrown === undefined ? {} : { thrown }),
    });
    const { outcome } = ended.result;
    if (ended.result.outcome === 'error') quietly({ type: 'error:harness', message: ended.result.message });
    const transcript = renderTranscript(said, {
      outcome,
      ...(ended.result.outcome === 'blocked' ? { message: ended.result.reason } : {}),
      costEstimate: ended.costEstimate,
    });
    progress.ended = true;
    try {
      emit({
        type: 'harness:session_end',
        ...(state.sessionId === undefined ? {} : { sessionId: state.sessionId }),
        outcome,
        reason: ended.endReason,
        turns: state.turns,
        toolCalls: state.toolCalls,
        denials: state.denials,
        usage: state.spent,
      });
    } catch (error) {
      // An onEvent that throws on the end fails the session as one that throws earlier does, keeping what it spent.
      if (ended.result.outcome === 'error') return { ...ended.result, transcript };
      const message = `claude-code: ${messageOf(error)}`;
      const { sessionId, usage, raw } = ended.result;
      const failed = renderTranscript(said, { outcome: 'error', message, costEstimate: ended.costEstimate });
      return { outcome: 'error', message, reason: 'harness', sessionId, usage, transcript: failed, raw };
    }
    return { ...ended.result, transcript };
  }

  /**
   * The error result of a throw that the session's own handling didn't catch, from building its options or reading its
   * end: a session that started still ends, unless its onEvent won't listen.
   */
  function failedOutright(request: HarnessRequest, reader: SessionReader, progress: Progress, error: unknown) {
    const message = `claude-code: ${messageOf(error)}`;
    const state = reader.state();
    if (progress.started && !progress.ended && !progress.deaf) {
      try {
        request.onEvent?.({ type: 'error:harness', message });
        request.onEvent?.({
          type: 'harness:session_end',
          ...(state.sessionId === undefined ? {} : { sessionId: state.sessionId }),
          outcome: 'error',
          reason: 'failed',
          turns: state.turns,
          toolCalls: state.toolCalls,
          denials: state.denials,
          usage: state.spent,
        });
      } catch {
        // An onEvent that throws hears no more.
      }
    }
    const said = [...progress.said, { type: 'error:harness', message } as const];
    return {
      outcome: 'error',
      message,
      reason: 'harness',
      sessionId: state.sessionId ?? '',
      usage: state.spent,
      transcript: renderTranscript(said, { outcome: 'error', message }),
      raw: null,
    } satisfies HarnessResult;
  }

  return {
    name: 'claude-code',
    async run(request) {
      if (request.signal?.aborted) {
        return {
          outcome: 'error',
          message: 'aborted',
          reason: 'harness',
          sessionId: '',
          usage: { costUsd: 0 },
          transcript: '',
          raw: null,
        };
      }
      const reader = createSessionReader({
        adapter: 'claude-code',
        model: request.model,
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(request.resume === undefined ? {} : { resumedFrom: request.resume.spent }),
      });
      const progress: Progress = { said: [], deaf: false, started: false, ended: false };
      let onAbort: (() => void) | undefined;
      // Each session's process leads a group of its own, gone before run() returns (D7).
      const spawner = createSpawner(request.signal === undefined ? {} : { signal: request.signal });
      try {
        const sessionAt = {
          ...sessionOptions(request, options.env, (toolUseId, denial) => reader.markDenied(toolUseId, denial)),
          spawnClaudeCodeProcess: spawner.spawn,
        };
        onAbort = () => (progress.cut ?? (() => sessionAt.abortController.abort()))();
        request.signal?.addEventListener('abort', onAbort, { once: true });
        return await session(request, reader, sessionAt, progress);
      } catch (error) {
        // A harness never rejects (ADR-0008).
        return failedOutright(request, reader, progress, error);
      } finally {
        if (onAbort !== undefined) request.signal?.removeEventListener('abort', onAbort);
        await spawner.reap();
      }
    },
    capabilities: () => ({ ...CAPABILITIES, budgets: [...CAPABILITIES.budgets] }),
    async forget({ sessionId, cwd }) {
      try {
        const remove = options.deleteSession ?? (await import('@anthropic-ai/claude-agent-sdk')).deleteSession;
        await remove(sessionId, { dir: cwd });
      } catch {
        // A transcript that is already gone, or can't be removed, is no failure of the run.
      }
    },
  };
}
