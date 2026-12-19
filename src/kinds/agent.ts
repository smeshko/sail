// The agent kind: one try of an agent step. It renders the prompt, runs one session on the harness, and checks what
// came back against the step's contract: the output against its schema, and every declared file in `$STAGE_OUT`. A
// corrective try is its call's to start.
//
// The harness is a port, and a repository may bring its own adapter, so nothing it returns or emits is trusted. A
// result that isn't one, a rejection and a throw are all harness errors. Its events are forwarded as they come, apart
// from the session's end: the kind emits that once, when the session is over, with the usage the harness returned.
import { writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { bindingValues, isWithin, prepareAgentPrompt } from '../engine/agent-prompt';
import { runRelative, stageOut, writeOwnFile } from '../engine/call-dir';
import { systemClock } from '../engine/clock';
import { type ContractError, type FileEntry, producesProblems, recordFiles, validateOutput } from '../engine/contract';
import { documentProblems, renderDocuments, validateDocuments } from '../engine/documents';
import { cloneIdentity, GIT_CEILING, gitCeiling } from '../engine/git-env';
import { Entry, MEMORY_ENTRY_FIELD, MEMORY_PROPOSAL_FILE } from '../engine/memory';
import { preamble } from '../engine/preamble';
import { sessionShape } from '../engine/sessions';
import type { CallEmit } from '../events/types';
import type { Harness, HarnessEvent, HarnessRequest } from '../ports/harness';
import { HarnessResult, Usage } from '../ports/types';
import { type AgentStep, EFFORTS, SYSTEM_MODES } from '../sdk/steps';
import type { StepContext, StepKind, StepRun } from './index';

const POLICIES = ['retry-once', 'fail'];

/** The longest delay a timer takes: a longer one fires at once, so a longer wait is set in steps. */
const LONGEST_MS = 2 ** 31 - 1;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The schema the agent submits against: the output schema's input, as draft-07. Zod throws on what it can't write. A step
 * with a memory prompt (and `withEntry`) also takes the optional `memoryEntry`, one memory entry or null.
 */
function submissionSchema(
  step: AgentStep,
  withEntry = true,
): { schema: Record<string, unknown> } | { problem: string } {
  let schema: Record<string, unknown>;
  try {
    schema = z.toJSONSchema(step.output, { target: 'draft-07', io: 'input' }) as Record<string, unknown>;
  } catch (error) {
    return { problem: `output can't be written as JSON Schema for the agent to submit against: ${messageOf(error)}` };
  }
  if (step.memoryPrompt === undefined) return { schema };
  const { properties } = schema;
  if (schema.type !== 'object' || typeof properties !== 'object' || properties === null) {
    return { problem: 'memoryPrompt needs an output that is an object' };
  }
  if (Object.hasOwn(properties, MEMORY_ENTRY_FIELD)) {
    return { problem: `memoryPrompt reserves the output field '${MEMORY_ENTRY_FIELD}'` };
  }
  if (!withEntry) return { schema };
  const { $schema: _draft, ...entry } = z.toJSONSchema(Entry, { target: 'draft-07', io: 'input' }) as Record<
    string,
    unknown
  >;
  return {
    schema: { ...schema, properties: { ...properties, [MEMORY_ENTRY_FIELD]: { anyOf: [entry, { type: 'null' }] } } },
  };
}

function problems(step: AgentStep): string[] {
  const found = [...producesProblems(step.produces), ...documentProblems(step.produces)];
  const { maxTurns, maxUsd, maxMinutes, maxIdleMinutes } = step.budget;
  if (maxIdleMinutes !== undefined && !(Number.isFinite(maxIdleMinutes) && maxIdleMinutes > 0)) {
    found.push(`budget.maxIdleMinutes must be a positive number: ${maxIdleMinutes}`);
  }
  if (!(Number.isInteger(maxTurns) && maxTurns >= 1)) {
    found.push(`budget.maxTurns must be a whole number of 1 or more: ${maxTurns}`);
  }
  if (!(Number.isFinite(maxUsd) && maxUsd > 0)) found.push(`budget.maxUsd must be a positive number: ${maxUsd}`);
  if (!(Number.isFinite(maxMinutes) && maxMinutes > 0)) {
    found.push(`budget.maxMinutes must be a positive number: ${maxMinutes}`);
  }
  if (step.onInvalidOutput !== undefined && !POLICIES.includes(step.onInvalidOutput)) {
    found.push(`onInvalidOutput must be 'retry-once' or 'fail': ${String(step.onInvalidOutput)}`);
  }
  if (step.effort !== undefined && !EFFORTS.includes(step.effort)) {
    found.push(`effort must be one of ${EFFORTS.join(', ')}: ${String(step.effort)}`);
  }
  if (step.system !== undefined) {
    if (typeof step.system !== 'string' || step.system === '') {
      found.push(`system must be a non-empty path: '${String(step.system)}'`);
    } else if (isAbsolute(step.system)) {
      found.push(`system must be relative to the stage directory: '${step.system}'`);
    }
  }
  if (step.resumePrompt !== undefined) {
    if (typeof step.resumePrompt !== 'string' || step.resumePrompt === '') {
      found.push(`resumePrompt must be a non-empty path: '${String(step.resumePrompt)}'`);
    } else if (isAbsolute(step.resumePrompt)) {
      found.push(`resumePrompt must be relative to the stage directory: '${step.resumePrompt}'`);
    }
  }
  if (step.memoryPrompt !== undefined) {
    if (typeof step.memoryPrompt !== 'string' || step.memoryPrompt === '') {
      found.push(`memoryPrompt must be a non-empty path: '${String(step.memoryPrompt)}'`);
    } else if (isAbsolute(step.memoryPrompt)) {
      found.push(`memoryPrompt must be relative to the stage directory: '${step.memoryPrompt}'`);
    } else if (step.memory === undefined) {
      found.push('memoryPrompt needs a memory');
    }
    if (step.produces !== undefined && MEMORY_PROPOSAL_FILE in step.produces) {
      found.push(`memoryPrompt reserves the file '${MEMORY_PROPOSAL_FILE}': the step can't produce it`);
    }
  }
  if (step.systemMode !== undefined && !SYSTEM_MODES.includes(step.systemMode)) {
    found.push(`systemMode must be one of ${SYSTEM_MODES.join(', ')}: ${String(step.systemMode)}`);
  } else if (step.systemMode !== undefined && step.system === undefined) {
    found.push(`systemMode '${step.systemMode}' needs a system file`);
  }
  found.push(...conventionProblems(step.conventions));
  const submission = submissionSchema(step);
  if ('problem' in submission) found.push(submission.problem);
  return found;
}

/** What `project.yaml`'s schema holds of its own list: distinct, non-empty paths, here also relative ones. */
export function conventionProblems(conventions: readonly string[] | undefined): string[] {
  if (conventions === undefined) return [];
  if (!Array.isArray(conventions)) return [`conventions must be a list of paths: ${String(conventions)}`];
  const found: string[] = [];
  const seen = new Set<string>();
  for (const name of conventions) {
    const inside = (why: string) => found.push(`conventions must be paths inside the repository: '${name}' ${why}`);
    if (typeof name !== 'string' || name === '') inside('is empty');
    else if (isAbsolute(name)) inside('is absolute');
    else if (seen.has(name)) found.push(`conventions names '${name}' twice`);
    seen.add(name);
  }
  return found;
}

/** Why `value` can't be written as JSON and read back the same, or undefined when it can. */
function unwritable(value: unknown, at = 'the output', seen = new Set<object>()): string | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? undefined : `${at} is ${value}`;
  if (typeof value !== 'object') return `${at} is ${value === undefined ? 'undefined' : `a ${typeof value}`}`;
  if (seen.has(value)) return `${at} holds itself`;
  const plain = Array.isArray(value) || [Object.prototype, null].includes(Object.getPrototypeOf(value));
  if (!plain) return `${at} is not a plain object`;
  // Array.from, not map: a hole in an array is an undefined member, which JSON would write as null.
  const members: [string, unknown][] = Array.isArray(value)
    ? Array.from(value, (item, index) => [`${at}[${index}]`, item])
    : Object.entries(value).map(([key, item]) => [`${at}.${key}`, item]);
  // Only what holds itself is refused: the same object in two places is written twice.
  seen.add(value);
  for (const [where, item] of members) {
    const problem = unwritable(item, where, seen);
    if (problem !== undefined) return problem;
  }
  seen.delete(value);
  return undefined;
}

type Checked = { ok: true; data: unknown } | { ok: false; message: string };

/**
 * Checks what the agent submitted against the step's schema, which holds what a JSON Schema can't say, and that what it
 * parsed to can be written to `result.json`.
 */
function checkOutput(step: AgentStep, submitted: unknown): Checked {
  const checked = validateOutput(step.output, submitted);
  if (!checked.ok) return { ok: false, message: `the output doesn't match its schema:\n${checked.message}` };
  const problem = unwritable(checked.data);
  if (problem !== undefined) return { ok: false, message: `the output can't be written as JSON: ${problem}` };
  return checked;
}

/** What a session's events said of it, for a harness that ends none or returns nothing. */
interface Seen {
  sessionId?: string;
  turns: number;
  toolCalls: number;
  denials: number;
  messages: string[];
  /** The harness reported its own failure. */
  failed: boolean;
  /** The last end the harness emitted, held back. */
  end?: Extract<HarnessEvent, { type: 'harness:session_end' }>;
  /** What the session last said it had spent: the running total of a usage update, or its own end's. */
  spent: Usage | undefined;
}

/** A whole number of 0 or more: the only count a result takes. A harness's events are typed, and never checked. */
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

const tokenCount = z.number().int().nonnegative();

/** The running total a usage update gives, as the port types it. */
const RunningTotal = z.object({
  tokens: z.object({ input: tokenCount, cacheRead: tokenCount, cacheWrite: tokenCount, output: tokenCount }),
  costUsdSoFar: Usage.shape.costUsd,
});

/** What a usage update says its session has spent so far, or undefined when what it says is no usage. */
function spentBy(update: unknown): Usage | undefined {
  const said = RunningTotal.safeParse(update);
  if (!said.success) return undefined;
  const { tokens, costUsdSoFar } = said.data;
  return {
    inputTokens: tokens.input,
    cacheReadTokens: tokens.cacheRead,
    cacheWriteTokens: tokens.cacheWrite,
    outputTokens: tokens.output,
    costUsd: costUsdSoFar,
  };
}

/** Listens to a session: each event goes on to `emit` as it comes, apart from the session's end, which is held back. */
function listen(emit: CallEmit): { seen: Seen; onEvent: (event: HarnessEvent) => void } {
  const seen: Seen = { turns: 0, toolCalls: 0, denials: 0, messages: [], failed: false, spent: undefined };
  const onEvent = (event: HarnessEvent): void => {
    switch (event.type) {
      case 'harness:session_end':
        seen.end = event;
        seen.spent = Usage.safeParse(event.usage).data ?? seen.spent;
        return;
      case 'harness:session_start':
        if (typeof event.sessionId === 'string') seen.sessionId = event.sessionId;
        break;
      case 'usage:update':
        if (isCount(event.turn)) seen.turns = Math.max(seen.turns, event.turn);
        seen.spent = spentBy(event) ?? seen.spent;
        break;
      case 'tool:start':
        seen.toolCalls++;
        break;
      case 'permission:denied':
        seen.denials++;
        break;
      case 'agent:message':
        seen.messages.push(event.text);
        break;
      case 'error:harness':
        seen.failed = true;
    }
    emit(event);
  };
  return { seen, onEvent };
}

/** The session facts an answer may hold, whether or not it is a result. */
const Reported = z.object({ sessionId: z.string(), usage: Usage, transcript: z.string() }).partial();

/** What a harness answered, sorted out. */
interface Answer {
  /** What it returned, when that is a result. */
  result?: HarnessResult;
  /** It returned a blocked result, sound but for its reason: the agent's to correct, and no failure of the harness. */
  reasonless: boolean;
  /** Why there is no result: what the harness threw, or what is wrong with what it returned. */
  broken?: string;
  /** The session id, usage and transcript it gave. An answer that gives one the port refuses gives none. */
  reported: z.infer<typeof Reported>;
}

const isBlocked = (answer: unknown): boolean =>
  typeof answer === 'object' && answer !== null && (answer as { outcome?: unknown }).outcome === 'blocked';

/** Runs one session. A harness never rejects, by its contract, and one that does or throws has failed. */
async function ask(harness: Harness, request: HarnessRequest): Promise<Answer> {
  let answer: unknown;
  try {
    answer = await harness.run(request);
  } catch (error) {
    return { reasonless: false, broken: `the harness failed: ${messageOf(error)}`, reported: {} };
  }
  const parsed = HarnessResult.safeParse(answer);
  if (parsed.success) return { result: parsed.data, reasonless: false, reported: parsed.data };
  const reported = Reported.safeParse(answer).data ?? {};
  if (isBlocked(answer) && parsed.error.issues.every((issue) => issue.path[0] === 'reason')) {
    return { reasonless: true, reported };
  }
  return { reasonless: false, broken: `the harness returned no result:\n${z.prettifyError(parsed.error)}`, reported };
}

async function run(step: AgentStep, context: StepContext): Promise<StepRun> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let armed = false;
  const idleMs = (step.budget.maxIdleMinutes ?? step.budget.maxMinutes / 4) * 60_000;
  const emit: CallEmit = (event) => {
    context.emit?.(event);
    if (event.type === 'prompt:rendered') armed = true;
    if (!armed) return;
    clearTimeout(timer);
    const wait = (ms: number): void => {
      const step = Math.min(ms, LONGEST_MS);
      timer = setTimeout(() => {
        if (ms > step) wait(ms - step);
        else {
          // Read only when a stall fires, so a run's clock moves for its events alone, as with no stall.
          const since = new Date((context.clock ?? systemClock)().getTime() - idleMs).toISOString();
          context.emit?.({ type: 'step:stalled', idleMs, since });
        }
      }, step);
      timer.unref();
    };
    wait(idleMs);
  };
  try {
    const { agent } = context;
    const key = context.key ?? `${context.stage}#${context.call}`;
    // Its call checks both before anything is written, so either is a bug in sail.
    if (agent === undefined) throw new Error(`${key}: an agent step ran with no harness`);
    const submission = submissionSchema(step);
    if ('problem' in submission) throw new Error(`${key}: ${submission.problem}`);

    const place = { try: context.try, validationTry: agent.validationTry };
    const on = { adapter: agent.harness.name, model: agent.model, ...(agent.backup === true ? { backup: true } : {}) };
    const sessionLog = join(context.paths.dir, 'session.log');
    const ended = (
      errors: ContractError[],
      record: Record<string, unknown>,
      files: StepRun['files'] = {},
    ): StepRun => ({
      outcome: 'error',
      output: null,
      files,
      errors,
      record,
    });

    // The call's conventions replace the step's own, which replace the project's.
    const conventions = agent.callConventions ?? step.conventions ?? agent.conventions;
    const promptOptions = (file: string, withMemory: boolean, withRules = false) => ({
      sailDir: dirname(context.config),
      file: resolve(context.stageDir, file),
      bindings: agent.bindings,
      inputs: context.inputs,
      ...(step.system === undefined
        ? {}
        : { system: { file: resolve(context.stageDir, step.system), mode: step.systemMode ?? 'append' } }),
      ...(step.memory === undefined || !withMemory ? {} : { memory: step.memory }),
      ...(withRules && step.memoryPrompt !== undefined
        ? { memoryRules: resolve(context.stageDir, step.memoryPrompt) }
        : {}),
      ...(conventions === undefined ? {} : { conventions }),
      ...(agent.feedback === undefined ? {} : { feedback: agent.feedback }),
    });
    // The rules of a memory prompt end the step's prompt. One that can't be read or rendered is no failure of the step:
    // it runs without them, and without the field they ask for.
    const withRules = prepareAgentPrompt(promptOptions(step.prompt, true, true));
    const rulesFailed = withRules.ok && withRules.memoryRules?.ok === false ? withRules.memoryRules.message : undefined;
    const full = rulesFailed === undefined ? withRules : prepareAgentPrompt(promptOptions(step.prompt, true));
    const proposes = step.memoryPrompt !== undefined && rulesFailed === undefined;
    const bare = submissionSchema(step, false);
    const sent = proposes || !('schema' in bare) ? submission.schema : bare.schema;
    const shape = full.ok
      ? sessionShape({
          harness: agent.harness.name,
          model: agent.model,
          effort: agent.effort,
          permissions: step.permissions,
          conventions: full.conventionsText,
          system: full.system === undefined ? undefined : { text: full.system.text, mode: full.system.mode },
        })
      : '';
    // A first try of a step with a resume prompt, whose session was made the way this one would be, continues it.
    const resuming =
      agent.resume !== undefined &&
      step.resumePrompt !== undefined &&
      agent.validationTry === 1 &&
      agent.resume.shape === shape
        ? agent.resume
        : undefined;
    const prompt =
      resuming === undefined || step.resumePrompt === undefined
        ? full
        : prepareAgentPrompt(promptOptions(step.resumePrompt, false));
    /** A try that never reached a session: there is nothing to say of one, so an empty transcript and nothing spent. */
    const unstarted = (message: string): StepRun => {
      writeFileSync(sessionLog, '');
      return ended([{ reason: 'not_started', message }], {
        ...place,
        validationFailed: false,
        harness: { ...on, turns: 0, toolCalls: 0, denials: 0 },
        usage: { costUsd: 0 },
      });
    };
    if (!prompt.ok) return unstarted(prompt.message);
    // Each document starts the session as its template, rendered fresh into `$STAGE_OUT`: this try's own `out/`, or
    // the one a multi-step call's steps share, where an earlier try of the step may have left it.
    const templates = renderDocuments({
      produces: step.produces,
      stageDir: context.stageDir,
      values: bindingValues(agent.bindings, context.inputs),
      outDir: stageOut(context.paths),
      replace: true,
    });
    if (!templates.ok) return unstarted(templates.message);
    // Read before the prompt is rendered, which arms the stall timer: the git spawn must not eat into the session's silence.
    const identityBefore = await cloneIdentity(context.workspace, context.env ?? process.env);
    const promptPath = join(context.paths.dir, 'prompt.md');
    writeFileSync(promptPath, prompt.text);
    const sourceFile = resolve(
      context.stageDir,
      resuming === undefined ? step.prompt : (step.resumePrompt ?? step.prompt),
    );
    const rendered = {
      path: runRelative(context.runDir, promptPath),
      untrusted: prompt.untrusted,
      fragments: prompt.fragments,
      conventions: prompt.conventions,
      ...(prompt.system === undefined ? {} : { system: { path: prompt.system.path, mode: prompt.system.mode } }),
      ...(prompt.memory === undefined ? {} : { memory: prompt.memory }),
    };
    emit({
      type: 'prompt:rendered',
      try: context.try,
      ...rendered,
      bytes: prompt.bytes,
      parts: prompt.parts,
      ...(isWithin(context.runDir, sourceFile) ? { source: runRelative(context.runDir, sourceFile) } : {}),
      ...(resuming === undefined ? {} : { resumes: resuming.from }),
    });

    const keepsSession = agent.resumable === true && step.resumePrompt !== undefined;
    const { seen, onEvent } = listen(emit);
    const { result, reasonless, broken, reported } = await ask(agent.harness, {
      key,
      try: context.try,
      prompt: prompt.message,
      ...(prompt.conventionsText === undefined ? {} : { conventions: prompt.conventionsText }),
      ...(prompt.system === undefined ? {} : { system: { text: prompt.system.text, mode: prompt.system.mode } }),
      cwd: context.workspace,
      // The preamble and the git ceiling: what sail's own process inherited, credentials included, is not the
      // session's to read.
      env: {
        ...Object.fromEntries(preamble(context).map(({ name, value }) => [name, value])),
        [GIT_CEILING]: gitCeiling(context.runDir, context.env ?? process.env),
      },
      model: agent.model,
      ...(agent.effort === undefined ? {} : { effort: agent.effort }),
      permissions: step.permissions,
      budget: step.budget,
      outputSchema: sent,
      ...(keepsSession ? { resumable: true as const } : {}),
      ...(resuming === undefined ? {} : { resume: { sessionId: resuming.sessionId, spent: resuming.spent } }),
      ...(context.signal === undefined ? {} : { signal: context.signal }),
      onEvent,
    });
    // A session that leaves the clone's git identity changed is reported, whatever its outcome. Nothing is put back.
    const identityAfter = await cloneIdentity(context.workspace, context.env ?? process.env);
    if (
      identityBefore !== undefined &&
      identityAfter !== undefined &&
      (identityBefore.name !== identityAfter.name || identityBefore.email !== identityAfter.email)
    )
      emit({ type: 'git:identity_changed', try: context.try, before: identityBefore, after: identityAfter });

    // What the harness returned is the authority on its session, and what its events said stands in where it gave none:
    // a session that reported what it had spent, and then failed to return, still spent it.
    const usage = reported.usage ?? seen.spent ?? { costUsd: 0 };
    const sessionId = reported.sessionId ?? seen.sessionId;
    // The session's own end counts for it, where what it gives is a count: one that isn't would break `result.json`.
    const counted = (said: unknown, heard: number): number => (isCount(said) ? said : heard);
    const counters = {
      turns: counted(seen.end?.turns, seen.turns),
      toolCalls: counted(seen.end?.toolCalls, seen.toolCalls),
      denials: counted(seen.end?.denials, seen.denials),
    };
    const reason = seen.end?.reason;
    const record = {
      ...place,
      prompt: rendered,
      harness: {
        ...on,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...counters,
        ...(resuming === undefined ? {} : { resumes: resuming.from }),
      },
      usage,
    };
    const rawTranscript = reported.transcript ?? seen.messages.map((text) => `assistant: ${text}`).join('\n');
    const transcript = context.redact?.text(rawTranscript) ?? rawTranscript;
    // The session has had the directory to write in, so the transcript is made a new file, whatever it left by the name.
    writeOwnFile(sessionLog, transcript === '' ? '' : `${transcript}\n`);

    const failure = broken ?? (result?.outcome === 'error' ? result.message : undefined);
    if (failure !== undefined && !seen.failed) emit({ type: 'error:harness', message: failure });
    emit({
      type: 'harness:session_end',
      ...(sessionId === undefined ? {} : { sessionId }),
      outcome: result?.outcome ?? (reasonless ? 'blocked' : 'error'),
      ...(typeof reason === 'string' ? { reason } : {}),
      ...counters,
      usage,
    });

    if (failure !== undefined) {
      const reason = result?.outcome === 'error' ? (result.reason ?? 'harness') : 'harness';
      const resetsAt = result?.outcome === 'error' ? result.resetsAt : undefined;
      const scope = result?.outcome === 'error' && reason === 'usage_limit' ? result.scope : undefined;
      const error = {
        reason,
        message: failure,
        ...(resetsAt === undefined ? {} : { resetsAt }),
        ...(scope === undefined ? {} : { scope }),
      };
      return ended([error], { ...record, validationFailed: false });
    }
    if (reasonless) {
      const message = 'a blocked agent must give its reason: one with nothing in it was submitted';
      return ended([{ reason: 'invalid_output', message }], { ...record, validationFailed: true });
    }
    if (result?.outcome === 'blocked') {
      return {
        outcome: 'blocked',
        output: null,
        files: {},
        errors: [],
        record: { ...record, validationFailed: false, reason: result.reason },
      };
    }

    // A done session owes its output and every file it declared, and each one it broke is a problem of its own.
    const errors: ContractError[] = [];
    const submitted = result?.outcome === 'done' ? result.output : undefined;
    // The proposed entry is the engine's, not the stage's output: it comes out before the output is checked.
    const { entry: proposed, rest } = proposes ? takeEntry(submitted) : { entry: undefined, rest: submitted };
    const output = checkOutput(step, rest);
    if (output.ok) emit({ type: 'output:validated' });
    else {
      emit({ type: 'output:invalid', message: output.message });
      errors.push({ reason: 'invalid_output', message: output.message });
    }
    const { files, derived } = checkFiles(step, context, emit, errors, templates.placeholders);
    const checked = { ...record, ...(Object.keys(derived).length > 0 ? { derived } : {}) };
    if (errors.length > 0 || !output.ok) {
      return ended(errors, { ...checked, validationFailed: true }, files);
    }
    // The stage's result is settled: what the memory prompt comes to changes only its own record.
    const proposal =
      step.memoryPrompt === undefined ? undefined : settleProposal(step, context, emit, proposed, rulesFailed);
    return {
      outcome: 'done',
      output: output.data,
      files: { ...files, ...proposal?.files },
      errors: [],
      record: {
        ...checked,
        ...(proposal === undefined ? {} : { memoryPrompt: proposal.record }),
        validationFailed: false,
      },
      ...(sessionId === undefined ? {} : { session: { sessionId, shape } }),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** Splits the proposed entry off a submission: a plain object's own `memoryEntry` and the rest. Anything else is as it is. */
function takeEntry(submitted: unknown): { entry: unknown; rest: unknown } {
  if (typeof submitted !== 'object' || submitted === null || Array.isArray(submitted)) {
    return { entry: undefined, rest: submitted };
  }
  if (!Object.hasOwn(submitted, MEMORY_ENTRY_FIELD)) return { entry: undefined, rest: submitted };
  const { [MEMORY_ENTRY_FIELD]: entry, ...rest } = submitted as Record<string, unknown>;
  return { entry, rest };
}

/**
 * Settles what a done try's memory proposal came to, and records it as a `memory:proposal`. It never changes the step's
 * outcome: a rules file that couldn't be rendered, an entry that is invalid and a file that can't be written are each
 * recorded as the proposal's outcome.
 */
function settleProposal(
  step: AgentStep,
  context: StepContext,
  emit: CallEmit,
  entry: unknown,
  rulesFailed: string | undefined,
): { record: Record<string, unknown>; files: Record<string, FileEntry> } {
  const finish = (
    outcome: string,
    more: { id?: string; reason?: string } = {},
    files: Record<string, FileEntry> = {},
  ) => {
    emit({ type: 'memory:proposal', try: context.try, outcome: outcome as 'none', ...more });
    return { record: { outcome, ...more }, files };
  };
  if (rulesFailed !== undefined) return finish('failed', { reason: rulesFailed });
  if (entry === undefined || entry === null) return finish('none');
  const parsed = Entry.safeParse(entry);
  if (!parsed.success) return finish('dropped', { reason: 'invalid' });
  const out = stageOut(context.paths);
  const target = join(out, MEMORY_PROPOSAL_FILE);
  writeOwnFile(target, `${JSON.stringify({ memory: step.memory, entry: parsed.data }, null, 2)}\n`);
  const recorded = recordFiles({ [MEMORY_PROPOSAL_FILE]: 'file' }, out, context.runDir);
  const file = recorded.files[MEMORY_PROPOSAL_FILE];
  if (file === undefined) return finish('failed', { reason: `${MEMORY_PROPOSAL_FILE} could not be written` });
  emit({ type: 'file:produced', name: MEMORY_PROPOSAL_FILE, path: file.path, bytes: file.bytes, sha256: file.sha256 });
  return finish('proposed', { id: parsed.data.id }, { [MEMORY_PROPOSAL_FILE]: file });
}

/**
 * Records each declared file and validates each document among them, reporting each file as produced and then, for a
 * document, its verdict. Every problem goes into `errors`.
 */
function checkFiles(
  step: AgentStep,
  context: StepContext,
  emit: CallEmit,
  errors: ContractError[],
  placeholders: Record<string, string[]>,
): { files: Record<string, FileEntry>; derived: Record<string, unknown> } {
  const out = stageOut(context.paths);
  const produced = recordFiles(step.produces, out, context.runDir);
  const checked = validateDocuments({ produces: step.produces, files: produced.files, outDir: out, placeholders });
  const files: [string, FileEntry][] = [];
  for (const [name, entry] of Object.entries(produced.files)) {
    emit({ type: 'file:produced', name, path: entry.path, bytes: entry.bytes, sha256: entry.sha256 });
    const validation = Object.hasOwn(checked.validations, name) ? checked.validations[name] : undefined;
    if (validation === undefined) {
      files.push([name, entry]);
      continue;
    }
    emit({ type: 'file:validated', name, ok: validation.ok, checks: validation.checks });
    files.push([name, { ...entry, validation }]);
  }
  errors.push(...produced.errors, ...checked.errors);
  return { files: Object.fromEntries(files), derived: checked.derived };
}

export const agentKind: StepKind<AgentStep> = { kind: 'agent', problems, run };
