// Workflows: composition only. workflow() names its intake, and its body routes on outcomes through the typed `run`.
// run.stage() checks the bindings against the stage's contract and returns a result that narrows by outcome, so a
// wrongly wired call is a compile error. run.all() does the same for each call of a group, and resolves to their results
// in the order given. At run time the engine supplies `run` (Epic 03).

import type { z } from 'zod';
import type { Consumes, FileBinding, ProducedFile, ValueBinding } from './bindings';
import type { Intake } from './intake';
import type { EarlierSteps, KindOf, Produces, Stage, StageDefinition, Step } from './steps';

declare const noBindings: unique symbol;

/**
 * The value the workflow supplies for one binding: a produced file for `file()`, and for `value()` what its schema
 * parses, since the engine validates the value with it. That is the schema's input, which a transform can change.
 */
type Supplied<B> = B extends FileBinding ? ProducedFile : B extends ValueBinding<infer S> ? z.input<S> : never;

/** The bindings the workflow supplies. The engine resolves `gitDiff()` and `fromStep()` itself. */
type SuppliedKeys<C extends Consumes> = {
  [K in keyof C]: C[K] extends FileBinding | ValueBinding ? K : never;
}[keyof C];

type RequiredKeys<C extends Consumes> = {
  [K in SuppliedKeys<C>]: C[K]['isOptional'] extends false ? K : never;
}[SuppliedKeys<C>];

/** A stage the workflow supplies nothing to takes no bindings, or `{}`. It admits no key. */
export interface NoBindings {
  readonly [noBindings]?: never;
}

/** Merges an intersection into one object type, so a diagnostic prints the bindings as a single shape. */
type Flatten<T> = T extends infer U ? { [K in keyof U]: U[K] } : never;

/** What the workflow passes to `run.stage()` for a stage that consumes `C`. Optional bindings may be `undefined`. */
export type BindingsOf<C extends Consumes> = [SuppliedKeys<C>] extends [never]
  ? NoBindings
  : Flatten<
      { readonly [K in RequiredKeys<C>]: Supplied<C[K]> } & {
        readonly [K in Exclude<SuppliedKeys<C>, RequiredKeys<C>>]?: Supplied<C[K]> | undefined;
      }
    >;

/** `run.stage()`'s bindings argument, which may be left out when every binding is optional. */
type BindingsArgument<C extends Consumes> = [RequiredKeys<C>] extends [never]
  ? [bindings?: BindingsOf<C>]
  : [bindings: BindingsOf<C>];

/** The names of the files a call leaves: what the definition produces, and for a stage what each step produces. */
type FileNames<S extends StageDefinition> =
  | keyof S['produces']
  | (S extends Stage
      ? S['steps'][number] extends infer T
        ? T extends Step
          ? keyof T['produces']
          : never
        : never
      : never);

/** The files a call left, by name. */
export type ProducedFiles<F extends PropertyKey> = { readonly [K in F]: ProducedFile };

/** A script's result, or a stage's that ends in a script step: `passed` or `failed`, each with output and files. */
export interface ScriptResult<O, F extends PropertyKey> {
  readonly outcome: 'passed' | 'failed';
  /** Frozen, as the call's `result.json` holds it. */
  readonly output: O;
  readonly files: ProducedFiles<F>;
}

/** An agent that finished: its output and files. */
export interface DoneResult<O, F extends PropertyKey> {
  readonly outcome: 'done';
  /** Frozen, as the call's `result.json` holds it. */
  readonly output: O;
  readonly files: ProducedFiles<F> & { readonly 'memory-proposal.json'?: ProducedFile };
}

/** An agent that could not finish, and said why. It has no output to read. */
export interface BlockedResult {
  readonly outcome: 'blocked';
  readonly reason: string;
}

/** An agent's result, or a stage's that ends in an agent step. Rule out `blocked` before reading the output. */
export type AgentResult<O, F extends PropertyKey> = DoneResult<O, F> | BlockedResult;

/**
 * A stage that an earlier script step ended `failed`: that step's output, and the files the steps so far left. The
 * later steps' files don't exist.
 */
export interface StoppedResult<O, F extends PropertyKey> {
  readonly outcome: 'failed';
  /** Frozen, as the call's `result.json` holds it. */
  readonly output: O;
  readonly files: Partial<ProducedFiles<F>>;
}

/** What an earlier step can end a stage in: blocked for an agent step, failed with its own output for a script step. */
type StoppedBy<E, F extends PropertyKey> = E extends { readonly kind: 'agent' }
  ? BlockedResult
  : E extends { readonly kind: 'script'; readonly output: infer O extends z.ZodType }
    ? StoppedResult<z.infer<O>, F>
    : never;

/**
 * What `run.stage()` returns, by the kind of the definition's last step, and for a stage what an earlier step can end
 * it in. `error` reaches the workflow only through `{ onError: 'return' }`: by default the engine fails the run with
 * `stage_error`.
 */
export type Result<S extends StageDefinition> =
  | (KindOf<S> extends 'script'
      ? ScriptResult<z.infer<S['output']>, FileNames<S>>
      : AgentResult<z.infer<S['output']>, FileNames<S>>)
  | StoppedBy<EarlierSteps<S>, FileNames<S>>;

/** A call that broke its contract, handed back because the call passed `{ onError: 'return' }`. */
export interface ErrorResult {
  readonly outcome: 'error';
  /** What broke the call's contract: its errors' messages. */
  readonly reason: string;
}

/** How one call is made. */
export interface CallOptions {
  /** Hands an `error` outcome back to the workflow instead of failing the run with `stage_error`. */
  readonly onError?: 'return';
  /**
   * The conventions the call's agent steps are given, replacing their own lists and the config's for this call only.
   * Each is a path inside the repository that the run was given at its start: one of the config's list, a step's own, or
   * the workflow's `conventions`. A call naming any other path fails the run before its session.
   * A stage with no agent step refuses it.
   */
  readonly conventions?: readonly string[];
  /**
   * Command patterns the call's agent steps may run though their own `deny` names them, such as `npm test *`: each is
   * added to every agent step's `deny` as a `!` pattern for this call only. It widens no step's `commands`, so a step
   * with no shell stays without one, and the deny set still refuses what it names. A stage with no agent step refuses it.
   */
  readonly allow?: readonly string[];
  /**
   * Command patterns the call's agent steps may not run beyond their own `deny`, such as `scripts/deploy.sh *`: each is
   * added to every agent step's `deny` for this call only. A `!` pattern is refused, since `allow` is what takes a
   * command back out, and an `allow` pattern that matches a command still takes it out of these too. A stage with no
   * agent step refuses it.
   */
  readonly deny?: readonly string[];
}

/**
 * One call of a group: the stage, then its bindings, which may be left out when every binding is optional, or its
 * bindings and its options.
 */
export type AllCall<S extends StageDefinition = StageDefinition> =
  | readonly [definition: S, ...bindings: BindingsArgument<S['consumes']>]
  | readonly [definition: S, bindings: BindingsOf<S['consumes']>, options: CallOptions];

/** Each call of a group, checked against its own stage's contract. */
export type CheckedCalls<T extends readonly unknown[]> = {
  readonly [K in keyof T]: T[K] extends readonly [infer S extends StageDefinition, ...unknown[]] ? AllCall<S> : never;
};

/**
 * One call's result: options that may hold `onError: 'return'` let it be an `error` too. It distributes over a union of calls, as a
 * `.map()` choosing the options per call gives, so a call that may pass them keeps the `error`.
 */
type AllResult<C> = C extends readonly [infer S extends StageDefinition, unknown, infer O]
  ? O extends { readonly onError?: undefined }
    ? Result<S>
    : Result<S> | ErrorResult
  : C extends readonly [infer S extends StageDefinition, ...unknown[]]
    ? Result<S>
    : never;

/** Each call's result, in the order given: `{ onError: 'return' }` lets that call's result be an `error` too. */
export type AllResults<T extends readonly unknown[]> = { -readonly [K in keyof T]: AllResult<T[K]> };

/**
 * One pass through a loop. A failed pass hands `In` to `fail()`, and the engine parses it with the loop's `feedback`
 * schema into the next pass's `previous`, an `Out`. They differ only when the schema transforms.
 */
export interface Iteration<Out = undefined, In = Out> {
  /** What the previous pass failed with, parsed. `undefined` on the first pass. */
  readonly previous: Out | undefined;
  /** Ends this pass as failed, carrying `feedback` into the next pass's `previous`. */
  fail(...feedback: [In] extends [undefined] ? [] : [feedback: In]): void;
}

export interface LoopOptions {
  /** The most passes the loop makes. */
  readonly max: number;
  /**
   * Lets a stage's call continue the session of its call in the previous pass, in the same process. Off by default.
   * Only an agent step that declares a `resumePrompt` is resumed.
   */
  readonly resume?: boolean;
}

export interface Run<I extends z.ZodType = z.ZodType, P extends Produces = Produces, S = undefined> {
  /** The typed value the intake built. It is frozen: every replay reads the same value, so changing it throws. */
  readonly input: z.infer<I>;
  /**
   * The workflow's settings: `settings.json` as the declared `settings` schema parsed it when the run started, read from
   * the run header, so a resume gets the values the run began with. Frozen. `undefined` for a workflow that declares none.
   */
  readonly settings: S;
  /** What the intake left: its files, by name. */
  readonly intake: { readonly files: ProducedFiles<keyof P> };
  /** Calls a stage with its bindings, and resolves to its result. */
  stage<S extends StageDefinition>(definition: S, ...bindings: BindingsArgument<S['consumes']>): Promise<Result<S>>;
  /** Calls a stage with its bindings and options that never hold `onError`. */
  stage<S extends StageDefinition>(
    definition: S,
    bindings: BindingsOf<S['consumes']>,
    options: CallOptions & { readonly onError?: undefined },
  ): Promise<Result<S>>;
  /** Calls a stage with its bindings and options that may hold `onError: 'return'`, so it resolves to an `error` too. */
  stage<S extends StageDefinition>(
    definition: S,
    bindings: BindingsOf<S['consumes']>,
    options: CallOptions,
  ): Promise<Result<S> | ErrorResult>;
  /**
   * Calls the stages of a group at once, each with its bindings and options, and resolves to their results in the
   * order given. Keys are assigned in that order before any call starts, each call is journaled as it completes, and a
   * resume runs only the calls not journaled yet. An `error` doesn't stop the others: the group ends, then fails the
   * run unless that call passed `{ onError: 'return' }`. A list built with `.map()` needs `as const` on each call.
   */
  all<const T extends readonly (readonly [StageDefinition, ...unknown[]])[]>(
    calls: T & CheckedCalls<T>,
  ): Promise<AllResults<T>>;
  /** A bounded loop whose failed passes carry `feedback`, checked against its schema. */
  loop<F extends z.ZodType>(
    name: string,
    options: LoopOptions & { readonly feedback: F },
  ): Iterable<Iteration<z.output<F>, z.input<F>>>;
  /** A bounded loop whose passes carry nothing forward. */
  loop(name: string, options: LoopOptions): Iterable<Iteration>;
  /**
   * Fails the run with a reason. Write `return run.fail(…)`: TypeScript narrows on a call that never returns only
   * through an explicitly typed reference, and `run` is contextually typed, so a bare `run.fail(…);` statement leaves
   * the result it guards un-narrowed.
   */
  fail(reason: string): never;
  /**
   * Hands the run's ticket or pull request to a person. Like `fail` it ends the run `failed` with `workflow_failed`,
   * its message the reason, and write `return run.handOver(…)` for the same narrowing reason; it also records the
   * hand-over, the reason and the next step, on `run:end` and in the summary, so it is told from a real failure.
   */
  handOver(reason: string, options?: HandOverOptions): never;
}

/** What `run.handOver()` records beside its reason. */
export interface HandOverOptions {
  /** What the person does next. */
  readonly nextStep?: string;
}

/** A watch interval: a number of seconds, minutes or hours, such as `30s`, `5m` or `1h`. */
export type Duration = `${number}${'s' | 'm' | 'h'}`;

export interface Watch {
  readonly every: Duration;
  /** The designation label to poll for. The engine defaults to project.yaml's `label`. */
  readonly label?: string;
}

/** A schedule: the watcher starts a run of the workflow each time `every` has passed since the last. */
export interface Schedule {
  readonly every: Duration;
}

export interface WorkflowOptions<In extends Intake = Intake> {
  /** The intake that builds the run's input. */
  readonly intake: In;
  readonly version?: number;
  readonly description?: string;
  /** Watching: the watcher starts a run for each designated source. */
  readonly watch?: Watch;
  /** Scheduling: the watcher starts a run, from a tick, each time `every` has passed. Not with `watch`. */
  readonly schedule?: Schedule;
  /** How many runs of a watched or scheduled workflow may be in flight at once. */
  readonly maxConcurrentRuns?: number;
  /**
   * Runs a ticket that waits on an open prerequisite, in the queue and from a manual start alike, as
   * `--ignore-prerequisites` does: for a workflow that needs nothing a prerequisite delivers, such as one that only
   * judges its ticket. A watcher reads it when it starts watching the workflow.
   */
  readonly ignorePrerequisites?: boolean;
  /** The most one run may use, field by field over `project.yaml`'s `budgets.run`. */
  readonly budget?: { readonly maxUsd?: number; readonly maxMinutes?: number };
  /**
   * The schema of the workflow's settings: `settings.json` in its folder, checked against it when a run starts and
   * recorded in the run header. A workflow that declares it needs the file, and one that doesn't can't have it.
   */
  readonly settings?: z.ZodType;
  /**
   * Extra convention files, inside the repository, that the workflow's calls may name in their `conventions` option. The
   * run copies them at its start, and a start or `sail check` refuses one that is missing. Declaring a file gives it to no
   * step by itself.
   */
  readonly conventions?: readonly string[];
}

/**
 * A watched or scheduled workflow declares `watch` or `schedule` with `maxConcurrentRuns`, and any other neither. A
 * workflow is never both. A union of the shapes would report a missing bound as a bad `every`, so the rule is checked
 * against the options as written.
 */
export type WatchRule<O> = O extends { readonly watch: object }
  ? { readonly maxConcurrentRuns: number; readonly schedule?: never }
  : O extends { readonly schedule: object }
    ? { readonly maxConcurrentRuns: number; readonly watch?: never }
    : O extends { readonly maxConcurrentRuns: number }
      ? { readonly watch: Watch }
      : unknown;

/** Types each option `workflow()` doesn't know as `never`, so a misspelt `watch` is an error, not an unwatched workflow. */
export type KnownOptions<O> = { readonly [K in Exclude<keyof O, keyof WorkflowOptions>]: never };

/** What `run.settings` is for options `O`: the declared schema's output, or `undefined` when there is none. */
export type SettingsOf<O> = O extends { readonly settings: infer S extends z.ZodType } ? z.infer<S> : undefined;

export type WorkflowBody<In extends Intake, R, S = undefined> = (
  run: Run<In['output'], In['produces'], S>,
) => Promise<R>;

export interface Workflow<In extends Intake = Intake, R = unknown> extends WorkflowOptions<In> {
  readonly kind: 'workflow';
  readonly name: string;
  readonly fn: WorkflowBody<In, R, unknown>;
}

/** Declares a workflow: its intake, whether it is watched or scheduled, and the body that composes stages. */
export function workflow<O extends WorkflowOptions, R>(
  name: string,
  options: O & WatchRule<O> & KnownOptions<O>,
  fn: WorkflowBody<O['intake'], R, SettingsOf<O>>,
): Workflow<O['intake'], R> {
  return { kind: 'workflow', name, ...options, fn: fn as WorkflowBody<O['intake'], R, unknown> };
}
