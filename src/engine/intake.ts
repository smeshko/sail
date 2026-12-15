// One try of a built-in intake: the call the engine makes before any workflow code (ADR-0009). The body runs in
// process, into `00-intake/call-1/`, and the try is recorded like a step's: its output checked against the intake's
// schema, its declared files recorded, `result.json` written, `intake:start` and `intake:end` around it. The runtime
// journals it and decides what its outcome means for the run.
//
// The call records the kind `builtin`: no step ran, so it has no exit, command or logs, and no `in/`, since the body
// reads the source from the run header.
//
// An intake of the repository's own runs no body: its steps are the stage `intake`, so they run as any stage's do, as
// the call `intake#1`, and intakeEmit() reports that call as the intake's events.
import { BUILTIN_INTAKES, type IntakeBody } from '../builtins/intakes/index';
import { readEvents } from '../events/consumers/ndjson';
import type { Emit } from '../events/types';
import type { StepRun } from '../kinds/index';
import type { CodeHost } from '../ports/code-host';
import { PortError } from '../ports/errors';
import type { TicketSource } from '../ports/ticket-source';
import type { WorkspacePort } from '../ports/workspace';
import type { Intake, Stage } from '../sdk/index';
import { type CallPaths, callPaths, createCallDir, runRelative, stageOut } from './call-dir';
import { type Clock, systemClock } from './clock';
import { type ContractError, recordFiles, validateOutput } from './contract';
import type { LoadedIntake } from './load-workflow';
import type { Redactor } from './redact';
import { buildResult, writeResult } from './result';
import { effortProblemsOf, memoryProblemsOf, systemProblemsOf } from './roster';
import type { Source } from './run-dir';
import { stepProblems } from './stage-call';

/** The intake's stage name: its call directory is `00-intake/`, and no stage may take the name. */
export const INTAKE_STAGE = 'intake';
/** The stage index of the intake's directory. The workflow's stages count from 1. */
export const INTAKE_INDEX = 0;
/** The key an intake is journaled under: its one call. */
export const INTAKE_KEY = `${INTAKE_STAGE}#1`;

/** Where the body's one input came from, as `consumed` records it. */
const CONSUMED = { source: 'run.json#/source' };

export interface IntakeRequest {
  redact?: Redactor;
  /** The absolute run directory. */
  runDir: string;
  runId: string;
  intake: LoadedIntake;
  body: IntakeBody;
  source: Source;
  ticketSource: TicketSource;
  /** The run's CodeHost, which the `pr` intake reads. */
  codeHost?: CodeHost;
  /** The run's workspace: the port, and the absolute path of the run's worktree, where the `pr` intake takes its diff. */
  workspace?: { port: WorkspacePort; path: string };
  /** The prefix a ticket's branch is named with, which the `pr` intake checks the ticket marker against. */
  branchPrefix?: string;
  /** 1 unless an earlier try was interrupted. */
  try?: number;
  signal?: AbortSignal;
  emit?: Emit;
  /** The clock the try's `startedAt` and `finishedAt` are read from. The system's by default. */
  clock?: Clock;
}

export interface RanIntake {
  /** The try's `result.json`, as written. */
  result: Record<string, unknown>;
  paths: CallPaths;
}

/** The body of a built-in intake, or undefined for an intake the repository exports: only a built-in runs. */
export function intakeBody(loaded: LoadedIntake): IntakeBody | undefined {
  return BUILTIN_INTAKES.get(loaded.definition);
}

/**
 * A repository intake's steps as the stage named `intake`, so they run as the call `intake#1`. Its `consumes` is the
 * `source` binding of the first step that declares one.
 */
export function ownIntakeStage(own: Intake): Stage {
  const steps = own.steps ?? [];
  const source = steps.flatMap((step) => {
    const binding = step.consumes.source;
    return binding === undefined ? [] : [binding];
  })[0];
  return {
    kind: 'stage',
    name: INTAKE_STAGE,
    consumes: source === undefined ? {} : { source },
    produces: own.produces,
    output: own.output,
    steps: steps as Stage['steps'],
  };
}

/** Why a repository's intake can't run, one message each, or none when it can. */
export function intakeProblems(own: Intake): string[] {
  const at = `intake '${own.name}'`;
  if (own.steps === undefined) {
    return BUILTIN_INTAKES.has(own) ? [] : [`${at} has no steps: only a built-in intake runs without them`];
  }
  const found = stepProblems(ownIntakeStage(own)).map((message) => message.replace(`stage '${INTAKE_STAGE}'`, at));
  for (const step of own.steps) {
    for (const [name, binding] of Object.entries(step.consumes)) {
      if ((binding.kind === 'file' || binding.kind === 'value') && name !== 'source') {
        found.push(
          `${at} step '${step.name}' consumes '${name}', and an intake's steps take only 'source' from the run`,
        );
      }
    }
  }
  found.push(...effortProblemsOf(at, own), ...systemProblemsOf(at, own), ...memoryProblemsOf(at, own));
  return found;
}

/**
 * `emit` for the call of a repository intake's steps, which runs as the stage `intake`: its `stage:start` and
 * `stage:end` become the `intake:start` and `intake:end` a built-in intake emits, and everything else is passed on. A
 * one-step intake has the kind of its step, and several steps are a `stage` that names them.
 */
export function intakeEmit(emit: Emit, own: Intake, origin: string): Emit {
  return (event) => {
    if (event.type === 'stage:start' && event.key === INTAKE_KEY) {
      return emit({
        type: 'intake:start',
        key: event.key,
        intake: own.name,
        kind: event.kind,
        ...(event.steps === undefined ? {} : { steps: event.steps }),
        origin,
        consumed: event.consumed,
        ...(event.harness === undefined ? {} : { harness: event.harness }),
      });
    }
    if (event.type === 'stage:end' && event.key === INTAKE_KEY) {
      return emit({ type: 'intake:end', key: event.key, outcome: event.outcome, resultPath: event.resultPath });
    }
    return emit(event);
  };
}

/** Why a run ends because its intake's one call didn't pass, as `outcome` and `reason` its journal line holds it. */
export function intakeFailure(name: string, outcome: string, reason: string): string {
  return `the intake '${name}' (${INTAKE_KEY}) ended in ${outcome}: ${reason}`;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** `value` as the intake's schema parses it, or why it isn't the run's input: the schema refuses it, or JSON can't hold it. */
function checkOutput(
  intake: LoadedIntake,
  value: unknown,
): { ok: true; data: unknown } | { ok: false; message: string } {
  const checked = validateOutput(intake.definition.output, value);
  if (!checked.ok) return { ok: false, message: `the output doesn't match its schema:\n${checked.message}` };
  try {
    // The result and the journal hold the output as JSON, and the workflow reads it back from there.
    if (JSON.stringify(checked.data) === undefined)
      return { ok: false, message: "the output can't be written as JSON" };
  } catch (error) {
    return { ok: false, message: `the output can't be written as JSON: ${messageOf(error)}` };
  }
  return checked;
}

/** What a body that returned left: its output checked, its declared files recorded, and each problem an error. */
function recordTry(intake: LoadedIntake, returned: unknown, out: string, runDir: string, emit: Emit): StepRun {
  const key = INTAKE_KEY;
  const errors: ContractError[] = [];
  const output = checkOutput(intake, returned);
  if (output.ok) emit({ type: 'output:validated', key });
  else {
    emit({ type: 'output:invalid', key, message: output.message });
    errors.push({ reason: 'invalid_output', message: output.message });
  }
  const produced = recordFiles(intake.definition.produces, out, runDir);
  for (const [name, { path, bytes, sha256 }] of Object.entries(produced.files)) {
    emit({ type: 'file:produced', key, name, path, bytes, sha256 });
  }
  errors.push(...produced.errors);
  return {
    outcome: errors.length > 0 ? 'error' : 'passed',
    output: errors.length > 0 || !output.ok ? null : output.data,
    files: produced.files,
    errors,
    record: {},
  };
}

/** Runs one try of a built-in intake and records it. A body that throws anything but a PortError rejects. */
export async function runIntake(request: IntakeRequest): Promise<RanIntake> {
  const { runDir, runId, intake } = request;
  const emit: Emit = request.emit ?? (() => {});
  const key = INTAKE_KEY;
  // Before the call directory exists, so a try that crashes creating it still shows it started.
  emit({
    type: 'intake:start',
    key,
    intake: intake.definition.name,
    kind: 'builtin',
    origin: 'builtin',
    consumed: CONSUMED,
  });
  const paths = callPaths(runDir, INTAKE_INDEX, INTAKE_STAGE, 1, request.try ?? 1);
  createCallDir(paths, { stageIn: false });

  const clock = request.clock ?? systemClock;
  const startedAt = clock();
  let returned: unknown;
  let failure: ContractError | undefined;
  const recorded: Record<string, unknown> = {};
  const source = request.source;
  const claimedEarlier =
    (request.try ?? 1) > 1 &&
    source.kind === 'ticket' &&
    readEvents(runDir).some(
      (event) => event.type === 'ticket:claimed' && event.key === INTAKE_KEY && event.ticketKey === source.ticketKey,
    );
  try {
    returned = await request.body({
      runId,
      claimedEarlier,
      record: (fields) => {
        Object.assign(recorded, fields);
      },
      source: request.source,
      ticketSource: request.ticketSource,
      ...(request.codeHost === undefined ? {} : { codeHost: request.codeHost }),
      ...(request.workspace === undefined ? {} : { workspace: request.workspace }),
      ...(request.branchPrefix === undefined ? {} : { branchPrefix: request.branchPrefix }),
      out: stageOut(paths),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
  } catch (error) {
    // A port that failed is the intake's outcome. Anything else the body throws is a bug in sail.
    if (!(error instanceof PortError)) throw error;
    failure = { reason: 'port', message: `${error.message} (${error.code})` };
  }
  const run: StepRun =
    failure === undefined
      ? recordTry(intake, returned, stageOut(paths), runDir, emit)
      : { outcome: 'error', output: null, files: {}, errors: [failure], record: {} };
  run.record = { ...run.record, ...recorded };
  const finishedAt = clock();

  const result = buildResult({
    runId,
    stage: INTAKE_STAGE,
    call: 1,
    kind: 'builtin',
    run,
    consumed: CONSUMED,
    startedAt,
    finishedAt,
  });
  writeResult(paths.result, result, request.redact === undefined ? {} : { redact: request.redact });
  emit({
    type: 'intake:end',
    key,
    outcome: run.outcome === 'passed' ? 'passed' : 'error',
    resultPath: runRelative(runDir, paths.result),
  });
  return { result, paths };
}
