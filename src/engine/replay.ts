// One replay: the workflow function run once from the top against the journal's entries (ADR-0001). Each journaled
// `run.stage()` returns its recorded result, and the replay ends at the first of these:
//   - the first call the journal doesn't hold, which the runtime then runs and journals before the next replay
//   - the first group the journal doesn't hold whole: its calls not journaled yet, which the runtime runs at once
//   - the workflow returning, `run.fail()` or `run.handOver()`
//   - an `error` the call didn't ask for, a replay that diverges from the journal, or a call that can't start
//
// Ending never relies on the workflow letting an exception through. The end is recorded first, and the first end
// recorded wins. Then the pending `run.stage()` returns a promise that never settles, so the code after its `await`,
// its `catch` and its `finally` never run, and a workflow's `try/catch` can't swallow the halt. `run.fail()` and `run.handOver()` throw
// only after its end is recorded, so catching it changes nothing.
//
// The entries are the stages' alone. A run's journaled `intake#1` is given beside them, never among them, and is where
// `run.input` and `run.intake.files` come from.
//
// Replay goes by position: request n must be journal entry n. That is how a request finds its result, and it catches a
// workflow whose calls changed between replays, which a lookup by key would silently accept. The key is not the whole
// of a call: the determinism guard also compares the fingerprints of the bindings the workflow asks with against the
// ones the journaled line carries, so two calls of one stage swapped, or a binding built from the clock, are caught. A
// line without fingerprints (an older run's) keeps the key check alone.
//
// A group, `run.all()`, keys its calls in the order given before it looks at the journal, so the same stage twice gets
// two consecutive calls. Its calls are journaled as they complete, so its lines are one run of entries in completion
// order, each carrying the group's keys in declaration order: that list is what the determinism guard compares, since
// the keys alone can't show a reorder. Its journaled calls come back in declaration order. A group with calls left is
// the journal's last: nothing else could be journaled while the workflow waited for it.
//
// Every replay passes the same moves again, so the loop and route events are emitted only past the journal's end, once
// every journaled call has been handed back. A move there is new: the workflow asking for a call the journal doesn't
// hold, returning, or calling `run.fail()`. A route records the last journaled call's outcome and that move. A loop's
// `break` is only known at the next move, since `for…of` also closes the loop when an exception leaves its body, so
// its `loop:exit` is held until then, and dropped if the replay ends another way.
import { join } from 'node:path';
import { z } from 'zod';
import type { Emit, NewEvent } from '../events/types';
import type { ProducedFile } from '../sdk/bindings';
import type { StageDefinition, Step } from '../sdk/steps';
import type { CallOptions, Iteration, Run, Workflow } from '../sdk/workflow';
import type { Supplied } from './bindings';
import { bindingChanges, fingerprintBindings } from './fingerprint';
import type { JournalEntry } from './journal';
import type { ReachedStage } from './load-workflow';
import type { StopReason } from './run-dir';

/** `definition` with each agent step's `deny` ending in `patterns`. Its other fields, and its script steps, are the same objects. */
function extendingDeny(definition: StageDefinition, patterns: readonly string[]): StageDefinition {
  const step = <S extends Step>(each: S): S =>
    each.kind === 'agent'
      ? { ...each, permissions: { ...each.permissions, deny: [...(each.permissions.deny ?? []), ...patterns] } }
      : each;
  if (definition.kind === 'stage') {
    const [first, ...rest] = definition.steps;
    return { ...definition, steps: [step(first), ...rest.map(step)] };
  }
  return step(definition);
}

/**
 * `definition` with each agent step's `deny` ending in `allowed` as `!` patterns, so those commands are no longer among
 * the step's denied ones: what a call's `allow` option runs. Its other fields, and its script steps, are the same objects.
 */
export function allowing(definition: StageDefinition, allowed: readonly string[]): StageDefinition {
  return extendingDeny(
    definition,
    allowed.map((pattern) => `!${pattern}`),
  );
}

/**
 * `definition` with each agent step's `deny` ending in `denied`, so those commands are among the step's denied ones:
 * what a call's `deny` option runs. Its other fields, and its script steps, are the same objects.
 */
export function denying(definition: StageDefinition, denied: readonly string[]): StageDefinition {
  return extendingDeny(definition, denied);
}

/** The first call the journal doesn't hold, ready to run. */
export interface PendingCall {
  /** `<stage>#<call>`. */
  key: string;
  stage: string;
  call: number;
  /** The stage directory's number: 1 plus the distinct stages requested before it. `00` is the intake's. */
  stageIndex: number;
  definition: StageDefinition;
  stageFile: string;
  supplied: Record<string, Supplied>;
  /** One short hash per value and file binding the workflow supplied, by name: journaled on the call's line. */
  fingerprints: Record<string, string>;
  /** The keys of the group the call belongs to, in declaration order, when it belongs to one. */
  group?: string[];
  /** Set when the call passed `{ onError: 'return' }`: the workflow takes any `error`, an unavailable port's too. */
  onError?: 'return';
  /** The call's `conventions` option: what its agent steps are given in place of their own lists. */
  conventions?: readonly string[];
  /** Asked inside a loop declared with `resume`, so the call's session may be resumed by a later pass. */
  resumable?: true;
  /** The key of the same stage's last call in the previous pass of that loop: set on the stage's first call in a pass. */
  resumes?: string;
}

export type ReplayEnd =
  | { kind: 'call'; call: PendingCall }
  /** A group the journal doesn't hold whole: its keys in declaration order, and its calls not journaled yet. */
  | { kind: 'group'; keys: string[]; calls: PendingCall[] }
  | { kind: 'completed'; result: unknown }
  | {
      kind: 'failed';
      stopReason: Extract<StopReason, 'workflow_failed' | 'stage_error' | 'determinism_violation'>;
      message: string;
      /** Set when the workflow ended with `run.handOver()`: why a person is needed, and what they do next. */
      handOver?: { reason: string; nextStep?: string };
    };

export interface ReplayOptions {
  workflow: Workflow;
  /** The roster: `run.stage()` matches a definition to its stage by identity. */
  stages: readonly ReachedStage[];
  entries: readonly JournalEntry[];
  /** The absolute run directory, which a journaled file's path is relative to. */
  runDir: string;
  /** The journaled `intake#1`: `run.input` is its output, and `run.intake.files` its files. Never among `entries`. */
  intake: JournalEntry;
  /** The workflow's settings, as the run header recorded them: `run.settings`, deep-frozen. */
  settings?: Record<string, unknown>;
  /** Where the loop and route events of moves past the journal's end go. */
  emit?: Emit;
}

/**
 * What `run.fail()` throws once its end is recorded. Never exported, so only a replay's own promise sees it. The
 * constructor is written out because Bun's coverage counts an implicit one as a function that never ran.
 */
class Halt extends Error {
  constructor() {
    super('the replay has ended');
  }
}

/**
 * A Halt thrown in a promise chain the workflow doesn't await, such as a `run.fail()` in a `.then()` nothing awaits,
 * rejects a promise nothing handles. Bun would print sail's internal error and exit 1, whatever end the replay
 * recorded. So the first replay registers this for the process: it drops a Halt, and throws anything else on, which
 * Bun reports as it would have.
 */
export function dropStrayHalt(reason: unknown): void {
  if (!(reason instanceof Halt)) throw reason;
}

/** A replay's end, or a bug in sail that makes `replay()` reject. */
type Recorded = ReplayEnd | { kind: 'crashed'; error: unknown };

const never = <T>(): Promise<T> => new Promise<T>(() => {});

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const isObject = (value: unknown): value is object =>
  (typeof value === 'object' && value !== null) || typeof value === 'function';

/**
 * Freezes `value` and everything it holds, and returns it. `run.input` is one object every replay reads, so a change
 * one replay made would reach the next, and an output the workflow changed would still claim its `result.json` in
 * `consumed`. Frozen, a change throws, and the run fails. A frozen object is taken as frozen all the way down.
 */
function deepFreeze<T>(value: T): T {
  if (isObject(value) && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const each of Object.values(value)) deepFreeze(each);
  }
  return value;
}

/**
 * Runs the workflow once against `entries`, and resolves with how the replay ended as soon as the end is recorded. The
 * workflow's own promise may never settle. An exception inside sail's `run` methods rejects instead.
 */
export function replay(options: ReplayOptions): Promise<ReplayEnd> {
  const { workflow, stages, entries, runDir, intake } = options;
  const emit = options.emit ?? (() => {});
  const input = deepFreeze(intake.output);
  const settings = deepFreeze(options.settings === undefined ? undefined : structuredClone(options.settings));
  /** Where `run.input` came from, as `consumed` records it: the intake's result. */
  const inputFrom = `${intake.resultPath}#/output`;
  if (!process.listeners('unhandledRejection').includes(dropStrayHalt)) process.on('unhandledRejection', dropStrayHalt);
  return new Promise<ReplayEnd>((resolve, reject) => {
    let ended = false;
    /** The next journal entry a request must match. */
    let position = 0;
    const calls = new Map<string, number>();
    const stageIndexes = new Map<string, number>();
    const loops = new Set<string>();
    /** The active loops declared with `resume`, innermost last: per stage, the keys of its calls in the two passes. */
    const resuming: {
      previous: Map<string, string>;
      current: Map<string, string>;
      seen: Set<string>;
    }[] = [];
    /** Each file handed to the workflow, to its run-relative path. */
    const files = new WeakMap<object, string>();
    /** Each output handed to the workflow, to its JSON pointer. */
    const pointers = new WeakMap<object, string>();
    /** The `break` of each loop left since the last move, innermost first, reported at the workflow's next move. */
    const pendingExits: NewEvent[] = [];

    /** A handle per file a journaled call left, by name: the only thing a `file()` binding takes. */
    function handles(entry: JournalEntry): Record<string, ProducedFile> {
      const produced = new Map<string, ProducedFile>();
      for (const [name, path] of Object.entries(entry.files)) {
        const handle = Object.freeze({ name }) as ProducedFile;
        files.set(handle, path);
        produced.set(name, handle);
      }
      return Object.fromEntries(produced);
    }
    const intakeFiles = handles(intake);
    // Parsing a loop's feedback makes a new object, which finds its pointer here.
    if (isObject(input)) pointers.set(input, inputFrom);

    /** Every journaled call has been handed back, so the workflow's moves from here on are new. */
    const live = () => position === entries.length;

    function flush(): void {
      for (const exit of pendingExits.splice(0)) emit(exit);
    }

    /** Reports a move past the journal's end: the loops it left, then the route from the last journaled call. */
    function move(took: string): void {
      flush();
      const last = entries[position - 1];
      if (last !== undefined) emit({ type: 'workflow:route', at: last.key, value: last.outcome, took });
    }

    function record(end: Recorded): void {
      if (ended) return;
      ended = true;
      const next = entries[position];
      if (end.kind === 'crashed') reject(end.error);
      else if (
        next === undefined ||
        end.kind === 'call' ||
        end.kind === 'group' ||
        (end.kind === 'failed' && end.stopReason === 'determinism_violation')
      ) {
        resolve(end);
      } else {
        const message = `the workflow ended where the journal has '${next.key}'`;
        resolve({ kind: 'failed', stopReason: 'determinism_violation', message });
      }
    }

    const failRun = (
      stopReason: 'workflow_failed' | 'stage_error' | 'determinism_violation',
      message: string,
      handOver?: { reason: string; nextStep?: string },
    ) => record({ kind: 'failed', stopReason, message, ...(handOver ? { handOver } : {}) });

    /** Where a value came from, as `consumed` records it. `WeakMap#get` gives undefined for a primitive. */
    const from = (value: unknown) => (value === input ? inputFrom : (pointers.get(value as object) ?? 'workflow'));

    /** A journaled call's result, as the workflow reads it. */
    function rebuild(entry: JournalEntry, key: string, callOptions: CallOptions | undefined): Promise<unknown> {
      switch (entry.outcome) {
        case 'blocked':
          return Promise.resolve({ outcome: 'blocked', reason: entry.reason ?? '' });
        case 'error':
          if (callOptions?.onError === 'return') {
            return Promise.resolve({ outcome: 'error', reason: entry.reason ?? '' });
          }
          failRun('stage_error', `${key} ended in error: ${entry.reason ?? ''}`);
          return never();
        default:
          if (isObject(entry.output)) pointers.set(deepFreeze(entry.output), `${entry.resultPath}#/output`);
          return Promise.resolve({ outcome: entry.outcome, output: entry.output, files: handles(entry) });
      }
    }

    /** What the workflow supplied, as `runCall()` takes it, or every problem with it. */
    function resolveBindings(
      definition: StageDefinition,
      bindings: unknown,
    ): { supplied: Record<string, Supplied>; fingerprints: Record<string, string> } | { problems: string[] } {
      if (!isObject(bindings)) return { problems: ['its bindings must be an object'] };
      // A Map, not assignment: `supplied['__proto__'] = …` would set the prototype, and the binding would go unchecked.
      const supplied = new Map<string, Supplied>();
      const problems: string[] = [];
      for (const [key, value] of Object.entries(bindings)) {
        if (value === undefined) continue;
        const declared = Object.hasOwn(definition.consumes, key) ? definition.consumes[key] : undefined;
        if (declared?.kind !== 'file') {
          supplied.set(key, { kind: 'value', value, from: from(value) });
          continue;
        }
        const path = isObject(value) ? files.get(value) : undefined;
        if (path === undefined) problems.push(`'${key}' needs a file a call produced`);
        else supplied.set(key, { kind: 'file', path: join(runDir, path), from: path });
      }
      if (problems.length > 0) return { problems };
      const all = Object.fromEntries(supplied);
      // One binding at a time, so the problem names the one canonical JSON can't encode.
      const fingerprints = new Map<string, string>();
      for (const [key, each] of supplied) {
        try {
          for (const [name, hash] of Object.entries(fingerprintBindings({ [key]: each }))) fingerprints.set(name, hash);
        } catch (error) {
          problems.push(`'${key}' can't be fingerprinted: ${messageOf(error)}`);
        }
      }
      if (problems.length > 0) return { problems };
      return { supplied: all, fingerprints: Object.fromEntries(fingerprints) };
    }

    /** The next call of `definition`'s stage: its number, its stage directory's number and its key. */
    function keyOf(definition: StageDefinition): { key: string; stage: string; call: number; stageIndex: number } {
      const stage = definition.name;
      const call = (calls.get(stage) ?? 0) + 1;
      calls.set(stage, call);
      if (!stageIndexes.has(stage)) stageIndexes.set(stage, stageIndexes.size + 1);
      const stageIndex = stageIndexes.get(stage) ?? 0;
      return { key: `${stage}#${call}`, stage, call, stageIndex };
    }

    const isStage = (definition: unknown): definition is StageDefinition =>
      isObject(definition) && typeof (definition as { name?: unknown }).name === 'string';

    /** The call `keyed` names, ready to run, or undefined once the run has failed on why it can't. */
    /**
     * Registers a call with the innermost resuming loop, whether journaled or not, and says what it may resume. A
     * group's member resumes none, and no call resumes it.
     */
    function marked(stage: string, key: string, inGroup: boolean): { resumable?: true; resumes?: string } {
      const loop = resuming.at(-1);
      if (loop === undefined) return {};
      const first = !loop.seen.has(stage);
      loop.seen.add(stage);
      if (inGroup) {
        loop.current.delete(stage);
        return {};
      }
      const resumes = first ? loop.previous.get(stage) : undefined;
      loop.current.set(stage, key);
      return { resumable: true, ...(resumes === undefined ? {} : { resumes }) };
    }

    function pending(
      keyed: ReturnType<typeof keyOf>,
      definition: StageDefinition,
      bindings: unknown,
      callOptions: CallOptions | undefined,
    ): Omit<PendingCall, 'group'> | undefined {
      const { key, stage } = keyed;
      const reached = stages.find((each) => each.definition === definition);
      if (reached === undefined) {
        failRun('workflow_failed', `${key} can't run: '${stage}' isn't a stage the workflow's roster holds`);
        return undefined;
      }
      const resolved = resolveBindings(definition, bindings);
      if ('problems' in resolved) {
        failRun('workflow_failed', `${key} can't run: ${resolved.problems.join('; ')}`);
        return undefined;
      }
      const conventions = callOptions?.conventions;
      const agentic =
        definition.kind === 'agent' ||
        (definition.kind === 'stage' && definition.steps.some((step) => step.kind === 'agent'));
      if (conventions !== undefined && !agentic) {
        failRun('workflow_failed', `${key} can't run: conventions apply only to a stage with an agent step`);
        return undefined;
      }
      const allowed = callOptions?.allow;
      if (allowed !== undefined && !agentic) {
        failRun('workflow_failed', `${key} can't run: allow applies only to a stage with an agent step`);
        return undefined;
      }
      const denied = callOptions?.deny;
      if (denied !== undefined && !agentic) {
        failRun('workflow_failed', `${key} can't run: deny applies only to a stage with an agent step`);
        return undefined;
      }
      const negated = denied?.find((pattern) => pattern.startsWith('!'));
      if (negated !== undefined) {
        failRun('workflow_failed', `${key} can't run: deny names ${negated}, a ! pattern: allow takes a command out`);
        return undefined;
      }
      // A call's `deny` adds its commands to each agent step's deny list, and its `allow` then takes its own back out,
      // both for this call only.
      const narrowed = denied === undefined ? definition : denying(definition, denied);
      return {
        ...keyed,
        definition: allowed === undefined ? narrowed : allowing(narrowed, allowed),
        stageFile: join(reached.dir, 'stage.ts'),
        ...resolved,
        ...(callOptions?.onError === 'return' ? { onError: 'return' as const } : {}),
        ...(conventions === undefined ? {} : { conventions }),
      };
    }

    const listed = (keys: readonly string[]) => `[${keys.join(', ')}]`;

    /** Why the bindings the workflow asks `journaled` with aren't the ones it was journaled with, or undefined. */
    function diverged(key: string, definition: StageDefinition, bindings: unknown, journaled: JournalEntry) {
      if (journaled.bindings === undefined) return undefined;
      const resolved = resolveBindings(definition, bindings);
      if ('problems' in resolved) {
        return `the workflow asked for '${key}' with bindings the journal can't match: ${resolved.problems.join('; ')}`;
      }
      const changes = bindingChanges(journaled.bindings, resolved.fingerprints);
      return changes === undefined
        ? undefined
        : `the workflow asked for '${key}' with other bindings than the journal's: ${changes}`;
    }

    function request(definition: StageDefinition, bindings: unknown, callOptions?: CallOptions): Promise<unknown> {
      if (ended) return never();
      if (!isStage(definition)) {
        failRun('workflow_failed', `run.stage() was given ${String(definition)}, not a stage`);
        return never();
      }
      const keyed = keyOf(definition);
      const { key } = keyed;
      const mark = marked(keyed.stage, key, false);

      const journaled = entries[position];
      if (journaled !== undefined) {
        if (journaled.group !== undefined) {
          const message = `the workflow asked for '${key}' where the journal has the group ${listed(journaled.group)}`;
          failRun('determinism_violation', message);
          return never();
        }
        if (journaled.key !== key) {
          failRun('determinism_violation', `the workflow asked for '${key}' where the journal has '${journaled.key}'`);
          return never();
        }
        const other = diverged(key, definition, bindings, journaled);
        if (other !== undefined) {
          failRun('determinism_violation', other);
          return never();
        }
        position++;
        return rebuild(journaled, key, callOptions);
      }

      const call = pending(keyed, definition, bindings, callOptions);
      if (call === undefined) return never();
      move(key);
      record({ kind: 'call', call: { ...call, ...mark } });
      return never();
    }

    /**
     * A group: every call keyed in the order given, then its journaled calls handed back in that order once all are,
     * or the calls left recorded as the replay's end.
     */
    function group(list: unknown): Promise<unknown[]> {
      if (ended) return never();
      if (!Array.isArray(list)) {
        failRun('workflow_failed', `run.all() was given ${String(list)}, not a list of calls`);
        return never();
      }
      if (list.length === 0) return Promise.resolve([]);
      const members: {
        keyed: ReturnType<typeof keyOf>;
        definition: StageDefinition;
        bindings: unknown;
        options?: CallOptions | undefined;
      }[] = [];
      for (const [index, element] of list.entries()) {
        const [definition, bindings = {}, options] = Array.isArray(element) ? element : [];
        if (!Array.isArray(element) || element.length > 3 || !isStage(definition)) {
          failRun('workflow_failed', `run.all()'s call ${index + 1} is not [stage, bindings, options]`);
          return never();
        }
        members.push({ keyed: keyOf(definition), definition, bindings, options: options as CallOptions | undefined });
      }
      const keys = members.map((member) => member.keyed.key);
      for (const member of members) marked(member.keyed.stage, member.keyed.key, true);
      const same = (group: readonly string[] | undefined) =>
        group !== undefined && group.length === keys.length && group.every((key, i) => key === keys[i]);

      const first = entries[position];
      const done = new Map<string, JournalEntry>();
      if (first !== undefined) {
        if (first.group === undefined) {
          failRun(
            'determinism_violation',
            `the workflow asked for the group ${listed(keys)} where the journal has '${first.key}'`,
          );
          return never();
        }
        if (!same(first.group)) {
          const message = `the workflow asked for the group ${listed(keys)} where the journal has the group ${listed(first.group)}`;
          failRun('determinism_violation', message);
          return never();
        }
        while (done.size < keys.length && same(entries[position]?.group)) {
          const entry = entries[position] as JournalEntry;
          done.set(entry.key, entry);
          position++;
        }
        const after = entries[position];
        if (done.size < keys.length && after !== undefined) {
          failRun(
            'determinism_violation',
            `the journal holds '${after.key}' after the unfinished group ${listed(keys)}`,
          );
          return never();
        }
        for (const { keyed, definition, bindings } of members) {
          const journaled = done.get(keyed.key);
          const other = journaled && diverged(keyed.key, definition, bindings, journaled);
          if (other) {
            failRun('determinism_violation', other);
            return never();
          }
        }
        if (done.size === keys.length) {
          return Promise.all(
            members.map(({ keyed, options }) => rebuild(done.get(keyed.key) as JournalEntry, keyed.key, options)),
          );
        }
      }

      const calls: PendingCall[] = [];
      for (const { keyed, definition, bindings, options } of members) {
        if (done.has(keyed.key)) continue;
        const call = pending(keyed, definition, bindings, options);
        if (call === undefined) return never();
        calls.push({ ...call, group: keys });
      }
      if (done.size === 0) move(keys[0] as string);
      record({ kind: 'group', keys, calls });
      return never();
    }

    /** Records a failed run, then stops the workflow where it stands. */
    function halt(message: string, handOver?: { reason: string; nextStep?: string }): never {
      failRun('workflow_failed', message, handOver);
      throw new Halt();
    }

    /** Wraps a synchronous `run` method: an exception other than a Halt is a bug in sail, and crashes the replay. */
    function guarded<A extends unknown[], R>(method: (...args: A) => R): (...args: A) => R {
      return (...args) => {
        try {
          return method(...args);
        } catch (error) {
          if (error instanceof Halt) throw error;
          record({ kind: 'crashed', error });
          throw new Halt();
        }
      };
    }

    /**
     * A bounded loop: only `break` or `return` ends it, and asking for pass `max + 1` fails the run. A pass that
     * neither fails nor breaks runs again with no feedback, so a forgotten `fail()` costs passes, not a check.
     */
    function loop(
      name: string,
      loopOptions: { max: number; feedback?: z.ZodType; resume?: boolean },
    ): Iterable<Iteration<unknown>> {
      if (loops.has(name)) halt(`loop "${name}" is started twice in one replay`);
      loops.add(name);
      const max = loopOptions?.max;
      const schema = loopOptions?.feedback;
      if (!Number.isInteger(max) || max < 1) halt(`loop "${name}" needs a whole max of at least 1`);
      const resume = loopOptions?.resume;
      if (resume !== undefined && typeof resume !== 'boolean')
        halt(`loop "${name}" needs a resume that is true or false`);
      const mine = { previous: new Map<string, string>(), current: new Map<string, string>(), seen: new Set<string>() };
      let passes = 0;
      let pending: { value: unknown } | undefined;
      let registered = false;
      const leave = () => {
        const at = resuming.indexOf(mine);
        if (at >= 0) resuming.splice(at, 1);
      };

      const fail = guarded((feedback?: unknown) => {
        let value = feedback;
        if (schema !== undefined) {
          const parsed = schema.safeParse(feedback);
          if (!parsed.success) {
            halt(`loop "${name}" feedback doesn't match its schema:\n${z.prettifyError(parsed.error)}`);
          }
          value = parsed.data;
        }
        // Parsing makes a new object, so the parsed feedback carries the pointer of the output it came from, frozen
        // like that output.
        const pointer = isObject(feedback) ? pointers.get(feedback) : undefined;
        if (pointer !== undefined && isObject(value)) pointers.set(deepFreeze(value), pointer);
        pending = { value };
      });

      const next = guarded((): IteratorResult<Iteration<unknown>> => {
        if (ended) throw new Halt();
        if (passes === max) {
          if (live()) {
            flush();
            emit({ type: 'loop:exit', loop: name, iterations: passes, max, reason: 'exceeded' });
          }
          leave();
          halt(`loop "${name}" exceeded ${max}`);
        }
        if (resume === true && !registered) {
          registered = true;
          resuming.push(mine);
        }
        mine.previous = mine.current;
        mine.current = new Map();
        mine.seen = new Set();
        passes++;
        const previous = pending?.value;
        if (live()) {
          flush();
          const feedback = previous === undefined ? {} : { feedback: { from: from(previous) } };
          emit({ type: 'loop:iteration', loop: name, iteration: passes, max, ...feedback });
        }
        pending = undefined;
        return { done: false, value: { previous, fail } };
      });

      // `for…of` calls this on `break`, on `return` and when an exception leaves the body. Only the workflow's next
      // move shows it left on purpose, so the exit waits for it.
      const close = guarded((): IteratorResult<Iteration<unknown>> => {
        leave();
        if (!ended && live())
          pendingExits.push({ type: 'loop:exit', loop: name, iterations: passes, max, reason: 'break' });
        return { done: true, value: undefined };
      });

      return { [Symbol.iterator]: () => ({ next, return: close }) };
    }

    const run = {
      input,
      settings,
      intake: { files: intakeFiles },
      /** An exception here is a bug in sail: it ends the replay as a crash and never reaches the workflow. */
      stage(definition: StageDefinition, bindings: unknown = {}, callOptions?: CallOptions): Promise<unknown> {
        try {
          return request(definition, bindings, callOptions);
        } catch (error) {
          record({ kind: 'crashed', error });
          return never();
        }
      },
      /** An exception here is a bug in sail, as in `stage()`. */
      all(list: unknown): Promise<unknown[]> {
        try {
          return group(list);
        } catch (error) {
          record({ kind: 'crashed', error });
          return never();
        }
      },
      loop: guarded(loop),
      fail(reason: string): never {
        if (!ended && live()) move('fail');
        halt(String(reason));
      },
      handOver(reason: string, options?: { nextStep?: string }): never {
        if (!ended && live()) move('handOver');
        const text = String(reason);
        const nextStep = options?.nextStep;
        halt(text, {
          reason: text,
          ...(typeof nextStep === 'string' && nextStep !== '' ? { nextStep } : {}),
        });
      },
    } as unknown as Run;

    // Started from a `then`, so a body that throws before its first `await` rejects like any other.
    Promise.resolve(run)
      .then((ready) => workflow.fn(ready))
      .then(
        (result) => {
          if (!ended && live()) move('end');
          record({ kind: 'completed', result });
        },
        (error: unknown) => {
          // A Halt's end is already recorded.
          if (!(error instanceof Halt)) failRun('workflow_failed', `workflow threw: ${messageOf(error)}`);
        },
      );
  });
}
