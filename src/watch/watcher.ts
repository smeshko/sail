// The watcher: one repository's watch set, held in memory, each workflow in it polled and dispatched, until the set
// empties or the watcher is told to stop (ADR-0019).
//
// It starts in this order: it opens every workflow it is asked to watch, refusing on the first that refuses and on
// two that poll one label; it empties its inbox, so a command a stopped watcher left changes nothing; it records
// itself in its repository's registry entry, refusing when a live watcher holds its name or one of its labels; and
// only then does each workflow get its `watch:added`, a poller of its own and a dispatcher, all of them before any
// first poll's re-read resumes, so the first polls share one read of the committed `.sail/`, and the start waits for
// them together, for at most `FIRST_POLL_MS`. A first poll that settles asks for a tick at once, so a ready workflow dispatches while another's first poll is out;
// until the start has printed its `watch set:` line, such a tick only dispatches, leaving the inbox to the ticks after. Its inbox is emptied
// before it is live because a second `sail watch` drops its command only once it sees a live watcher in the registry.
//
// Before each poll of a workflow, when `rereadWatch` is given, the watcher re-reads its watch declaration as the default
// branch's tip commits it, and applies a change of cap, label or interval to its poller, dispatcher and queue, saying so
// with a fresh `watch:added`. A re-read that refuses, a changed kind or a label another workflow or watcher polls keeps
// the last declaration, and prints `workflow '<w>' keeps its watch config: <why>` once per reason.
//
// A tick every second, never two at once, drains the inbox, asks `checkConfig()` whether the config can be dispatched
// on (and prints what it warns of, when that changes), then runs each workflow's dispatch in the order the set was formed: one the config can't be dispatched on settles
// what ended but starts and resumes nothing. A run's process ending asks for a tick at once. The commands:
// - `watch`: opens the workflows not watched yet, refuses a label the set or another watcher already polls, records
//   the new labels, and adds them. Watched already, it changes nothing.
// - `unwatch`: stops the workflow's poller and dispatch and emits its `watch:removed`. Its queue is kept and its live
//   runs are left running: a later `watch` of it adopts them, then dispatches from the queue. `sail stop` is how to end a
//   run. An empty set stops the watcher.
// - `poll`: polls a watched workflow now. One outside the set is rejected.
// - `add`, `requeue` and `drop`: a change to a watched workflow's queue by hand, each safe to apply twice. `add` checks
//   the ticket as a start does, designated and in a pick-up state unless forced, and queues it, forced when it was. `requeue`
//   puts a parked or failed item back as queued, unless its last run has not ended: that run still holds the branch.
//   `drop` takes out any item but a dispatched one, whose run has not been settled. One outside the set is rejected.
// A rejected command prints its reason, and the set stays as it was.
//
// Stopping, on an empty set or on Ctrl-C, stops every poller and the tick, emits `watch:removed` for what is left,
// clears the registry field and resolves `done`. Runs in flight carry on: they are detached, and neither the watcher's
// stop nor an `unwatch` asks anything of them.
//
// Before its dispatchers run, a tick starts a fast-forward of the clone when the workspace can (`workspace.fastForward()`):
// only when some workflow has an item due or a dispatch held for definitions that need a newer sail, none is in flight,
// and no oftener than `fastForwardMs`, bar a hold, which asks at once. The tick never waits on it, so a slow or
// unreachable remote holds up no dispatch, settle or command; a move kicks the next tick. A move prints `clone fast-forwarded to <sha7>`; one the adapter blocks
// prints `clone not fast-forwarded: <why>` once per distinct reason, and that reason ends a newer-sail hold's, so a
// person sees what to do. The adapter moves nothing of the user's: any state but a clean default branch is left alone.
//
// Once its first workflows are added, a starting watcher sweeps the worktrees of ended runs (`workspace.sweep()`): a
// completed or failed run whose worktree was left behind, as when its release failed. Runs that are running,
// suspended or interrupted keep theirs. It is the one slow git step the watcher's own process waits on, and rare.
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isAlive as processIsAlive, releaseLease, takeLease } from '../adapters/leases';
import { DEFAULT_BRANCH_PREFIX } from '../engine/branch';
import type { ProjectConfig } from '../engine/config';
import { readStatus, runsDir as runsDirOf } from '../engine/run-dir';
import { resolveSource } from '../engine/source';
import type { QueueEvent } from '../events/types';
import type { CodeHost } from '../ports/code-host';
import { sameLabel } from '../ports/labels';
import type { TicketSource } from '../ports/ticket-source';
import type { WorkspacePort } from '../ports/workspace';
import { createDispatcher, type Dispatcher } from './dispatch';
import { type Command, clearCommands, drainCommands } from './inbox';
import {
  errorLine,
  type FormatOptions,
  formatLines,
  queueLine,
  setLine,
  settledLine,
  stalledLine,
  sweptLine,
  type WatchLine,
} from './lines';
import {
  createPoller,
  openWatchTarget,
  type Poller,
  type Timers,
  type WatchDeclaration,
  type WatchTarget,
} from './poll';
import { DEFAULT_QUEUE_POLICY, dedupKey, type QueueItem, type QueuePolicy } from './queue-store';
import {
  claimWatcher,
  clearWatcher,
  type Holder,
  type IsAlive,
  keepWatcher,
  type RegistryEntry,
  ticketSourceKey,
  type WatcherFields,
} from './registry';
import { type SpawnedRun, type SpawnResumeOptions, type SpawnRunOptions, spawnResume, spawnRun } from './spawn';

/**
 * Where a watcher leases its repository's queues, under `.sail-runs/`: the branch leases' file protocol, keyed by
 * `QUEUE_LEASE`, held while the watcher runs and stale once its pid is dead. It is what keeps two watchers of one
 * `.sail/` apart when they start at the same instant, which the registry's read-back can't (both write one entry).
 */
export const QUEUE_LEASE_DIR = '.watcher';
const QUEUE_LEASE = { remote: 'watcher', branch: 'queue' } as const;

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * How long, in real time, adding workflows waits for their first polls, together, unless told otherwise. The first polls
 * start at once and share one read of the committed `.sail/`. A provider that doesn't answer by then can't hold up the
 * start or the tick a `watch` command is applied in: the poll goes on, and records its answer when it comes.
 */
export const FIRST_POLL_MS = 10_000;

/** Waits for `promise`, for at most `ms` of real time. */
async function atMost(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([promise, waited]);
  clearTimeout(timer);
}

/** How often the watcher fast-forwards the clone unless told otherwise. */
export const FAST_FORWARD_MS = 60_000;

/** How often the watcher ticks unless told otherwise. */
export const TICK_MS = 1000;

export interface WatcherOptions {
  sailDir: string;
  config: ProjectConfig;
  adapters: { ticketSource: TicketSource; codeHost: CodeHost; workspace: WorkspacePort };
  /** The repository's registry entry, as `repositoryEntry()` builds it: the watcher adds its field to it. */
  entry: RegistryEntry;
  registryDir: string;
  /** The workflows to watch from the start. */
  workflows: readonly string[];
  /** The environment the dispatched runs start in. */
  env: Readonly<Record<string, string>>;
  now: () => Date;
  timers: Timers;
  spawn?: (options: SpawnRunOptions) => SpawnedRun;
  /** Starts `sail resume <run>`: `spawnResume` when left out. */
  resume?: (options: SpawnResumeOptions) => SpawnedRun;
  isAlive?: IsAlive;
  tickMs?: number;
  /** How long adding workflows waits for their first polls, together: `FIRST_POLL_MS` when left out. */
  firstPollMs?: number;
  /** Receives each formatted line. */
  write: (text: string) => void;
  lines?: FormatOptions;
  policy?: QueuePolicy;
  /** The pid the watcher records itself under: this process's when left out. */
  pid?: number;
  /**
   * Why the config can't be dispatched on now (`problem`), such as a model alias its harness can't run, and what
   * it warns of (`warnings`), such as a backup with no login. Asked at every tick: while it answers a problem, nothing
   * starts or resumes, and the problem is printed once. A warning stops nothing: each is printed when the answer's
   * warnings change, first at the watcher's start.
   */
  checkConfig?: () => Promise<{ problem?: string; warnings: readonly string[] }>;
  /**
   * Reads workflow `name`'s watch declaration as the default branch's tip commits it: before each of its polls, the
   * watcher applies a change to its cap, label or interval. Left out, it keeps the declaration it started with.
   */
  rereadWatch?: (workflow: string) => Promise<WatchDeclaration | { refused: string }>;
  /** The least time between two fast-forwards of the clone: `FAST_FORWARD_MS` when left out. */
  fastForwardMs?: number;
  /** The running sail's SDK fingerprint, handed to each dispatcher: its own when left out. */
  sail?: () => string;
}

export interface Watcher {
  /** Resolves once the watcher has stopped. */
  done: Promise<void>;
  /** Stops it, after the tick in flight. */
  stop(): Promise<void>;
  /** The watch set, in the order it was formed. */
  watching(): string[];
}

/** Why an add for `workflow` is refused: it polls pull requests, and an add queues a ticket. */
export function addsNoTicket(workflow: string): string {
  return `workflow '${workflow}' polls pull requests: only a workflow that polls tickets takes an add`;
}

/** Why a watcher can't start, or can't take a label, when `holder` is in its way. */
export function holderRefusal(holder: Holder, name: string): string {
  const { watcher } = holder;
  const clone = dirname(watcher.sailDir);
  if (holder.kind === 'label') {
    return `the label '${holder.label}' on the ${watcher.ticketSource} ticket source is polled by the watcher of '${holder.entry.name}' in ${clone} (pid ${watcher.pid})`;
  }
  const where = holder.kind === 'here' ? 'here' : `in ${clone}`;
  return `a watcher for '${name}' already runs ${where} (pid ${watcher.pid}, since ${watcher.startedAt})`;
}

interface Watched {
  target: WatchTarget;
  poller: Poller;
  dispatcher: Dispatcher;
}

export async function startWatcher(options: WatcherOptions): Promise<Watcher | { refused: string }> {
  const { sailDir, config, timers, now, policy } = options;
  const { ticketSource, codeHost, workspace } = options.adapters;
  const pid = options.pid ?? process.pid;
  const isAlive = options.isAlive ?? processIsAlive;
  const tickMs = options.tickMs ?? TICK_MS;
  const runs = runsDirOf(sailDir);
  const startedAt = now().toISOString();
  const format = formatLines(options.lines);
  const print = (line: WatchLine | undefined) => {
    if (line !== undefined) options.write(format(line));
  };
  /** The workflows whose last poll failed, so the next one that succeeds says so. */
  const failing = new Set<string>();
  const onEvent = (event: QueueEvent) => {
    print(queueLine(event, failing.has(event.workflow)));
    if (event.type === 'queue:error') failing.add(event.workflow);
    if (event.type === 'queue:polled') failing.delete(event.workflow);
  };

  const set = new Map<string, Watched>();
  const watching = () => [...set.keys()];
  /** The ticket labels of `targets`: the registry claims those alone, since a pull request's lives in its code host. */
  const labelsOf = (targets: readonly WatchTarget[]) => [
    ...new Set(targets.filter((target) => target.kind === 'ticket').map((target) => target.label)),
  ];
  const watchedTargets = () => [...set.values()].map((watched) => watched.target);
  /**
   * Adds `targets` together and waits for their first polls together, for at most `firstPollMs` in all. Every target is
   * in the set, with its `watch:added`, before any first poll's re-read resumes, so the re-reads join one read of the
   * committed `.sail/` and the label checks in `reconfigure()` count every target. The wait is for the `watch set:` line
   * and for a caller that expects the queues polled; it is not for the dispatch: nothing at the start needs every
   * workflow, so a tick may run, before the sweep of ended runs' worktrees too, while other first polls are out. At the
   * start such a tick only dispatches (see `starting`). A `watch` command's tick waits for the
   * new workflows' first polls here too, since a tick is never run beside another.
   */
  const addAll = async (targets: readonly WatchTarget[]) => {
    const firsts = targets.map((target) => add(target));
    await atMost(Promise.all(firsts), options.firstPollMs ?? FIRST_POLL_MS);
  };

  /**
   * Why two of `all` poll one label, or undefined. One label per kind: a ticket workflow and a pull-request workflow may
   * both poll `sail`, which is the hand-over. A pull request's label matches whatever its case, so `sail` and `Sail` are
   * one label to two pull-request workflows.
   */
  const labelClash = (all: readonly WatchTarget[]): string | undefined => {
    // A scheduled workflow polls no label, so it clashes with none.
    const clash = (a: WatchTarget, b: WatchTarget) =>
      a.kind !== 'tick' && a.kind === b.kind && (a.kind === 'pr' ? sameLabel(a.label, b.label) : a.label === b.label);
    for (const [index, target] of all.entries()) {
      const other = all.slice(0, index).find((each) => clash(each, target));
      if (other !== undefined) {
        return `workflows '${other.workflow}' and '${target.workflow}' both poll the label '${target.label}'`;
      }
    }
    return undefined;
  };

  /** Opens the workflows of `names` not watched yet, refusing on one that refuses, or on two that poll one label. */
  const open = async (names: readonly string[]): Promise<WatchTarget[] | { refused: string }> => {
    const targets: WatchTarget[] = [];
    for (const name of new Set(names)) {
      if (set.has(name)) continue;
      const target = await openWatchTarget({
        sailDir,
        config,
        name,
        ticketSource,
        codeHost,
        now,
        onEvent,
        ...(policy ? { policy } : {}),
      });
      if ('refused' in target) return target;
      targets.push(target);
    }
    const clash = labelClash([...watchedTargets(), ...targets]);
    if (clash !== undefined) return { refused: clash };
    return targets;
  };

  /** The fields the watcher last recorded itself with. */
  let recorded: WatcherFields | undefined;
  /** Records the watcher with `labels`, or gives the refusal of what holds one of them. */
  const claim = (labels: string[]): string | undefined => {
    const fields = {
      pid,
      startedAt,
      sailDir: options.entry.sailDir,
      ticketSource: ticketSourceKey(ticketSource),
      labels,
    };
    const claimed = claimWatcher(options.registryDir, options.entry, fields, isAlive);
    if ('holder' in claimed) return holderRefusal(claimed.holder, options.entry.name);
    recorded = fields;
    return undefined;
  };
  /**
   * Why the watcher must stop, when it no longer holds its registry field alone: another live watcher of this
   * repository holds the field (two started at once, and it won), or another repository's took one of its labels while
   * the field was wrong.
   */
  const lost = (): string | undefined => {
    if (recorded === undefined) return undefined;
    const kept = keepWatcher(options.registryDir, options.entry, recorded, isAlive);
    if ('lost' in kept) {
      return `another watcher of '${options.entry.name}' runs here (pid ${kept.lost.pid}), recorded after this one: this one stops`;
    }
    if ('holder' in kept) return `${holderRefusal(kept.holder, options.entry.name)}: this watcher stops`;
    return undefined;
  };

  let stopped = false;
  /** Why the config can't be dispatched on, as `checkConfig()` last answered. */
  let configProblem: string | undefined;
  /** The warnings of `checkConfig()`, joined, as last printed. */
  let warned = '';
  /** Asks `checkConfig()` again, and prints a line when its answer changed. */
  const recheck = async () => {
    if (options.checkConfig === undefined) return;
    let problem: string | undefined;
    let warnings: readonly string[] = [];
    try {
      ({ problem, warnings } = await options.checkConfig());
    } catch (error) {
      problem = `the config can't be checked: ${messageOf(error)}`;
    }
    if (warnings.join('\n') !== warned) {
      warned = warnings.join('\n');
      for (const warning of warnings) {
        print({ at: now(), text: `warning: ${warning}: a call that reaches this backup skips it` });
      }
    }
    if (problem !== configProblem) {
      print(
        problem === undefined
          ? { at: now(), text: 'dispatch resumed: the config can be dispatched on again' }
          : errorLine(undefined, `dispatch paused until the config is fixed: ${problem}`, now()),
      );
    }
    configProblem = problem;
  };
  /** When the clone was last fast-forwarded or tried, and whether a hold asked for one at once. */
  let lastFastForward: number | undefined;
  let fastForwardAsked = false;
  /** Why the clone was not fast-forwarded as the last try left it, undefined once it moved or was up to date. */
  let notFastForwarded: string | undefined;
  /** Whether a watched workflow has an item due or a dispatch held for definitions that need a newer sail. */
  const wantsPull = () =>
    watchedTargets().some(
      (target) => target.store.due().length > 0 || target.store.snapshot().held?.sail !== undefined,
    );
  /** The fast-forward in flight, which the tick never waits on: a slow remote holds up no dispatch. */
  let pulling: Promise<void> | undefined;
  /** Starts a fast-forward of the clone when the workspace can, none is in flight, something wants it and the interval has passed. */
  const fastForward = () => {
    if (pulling !== undefined) return;
    pulling = pull().finally(() => {
      pulling = undefined;
    });
  };
  const pull = async () => {
    if (workspace.fastForward === undefined || !wantsPull()) return;
    const at = now().getTime();
    if (
      !fastForwardAsked &&
      lastFastForward !== undefined &&
      at - lastFastForward < (options.fastForwardMs ?? FAST_FORWARD_MS)
    ) {
      return;
    }
    fastForwardAsked = false;
    lastFastForward = at;
    try {
      const answer = await workspace.fastForward();
      if (answer.moved) {
        notFastForwarded = undefined;
        print({ at: now(), text: `clone fast-forwarded to ${answer.to.slice(0, 7)}` });
        kick();
      } else {
        if (answer.blocked !== undefined && answer.blocked !== notFastForwarded) {
          print({ at: now(), text: `clone not fast-forwarded: ${answer.blocked}` });
        }
        notFastForwarded = answer.blocked;
      }
    } catch (error) {
      print(errorLine(undefined, `the clone was not fast-forwarded: ${messageOf(error)}`, now()));
    }
  };
  /** Gives back the queues' lease: set once it is taken. */
  let release: (() => void) | undefined;
  let timer: unknown;
  let ticking: Promise<void> | undefined;
  let again = false;
  /**
   * True until the start has printed its set line and swept. A tick in that time, which a settled first poll asks for,
   * only dispatches: it leaves the inbox and the lost check to the first tick after the start, so a command dropped
   * during the start is applied after the start's `watch set:` line and can't stop the watcher before the start returns.
   */
  let starting = true;
  let resolveDone = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const schedule = (ms: number) => {
    if (stopped) return;
    if (timer !== undefined) timers.clear(timer);
    timer = timers.set(() => {
      timer = undefined;
      return tick();
    }, ms);
  };
  /** A run ended: tick at once, or right after the tick in flight. */
  const kick = () => {
    if (ticking === undefined) schedule(0);
    else again = true;
  };

  /** Why each workflow keeps its watch config, as its last re-read said, so a reason is said once. */
  const keeping = new Map<string, string>();
  /** The tick item each stalled scheduled workflow's line was printed for, so a stall is said once. */
  const stalled = new Map<string, string>();
  /**
   * Re-reads `target`'s watch declaration and applies what changed to its poller, dispatcher and queue. A re-read that
   * refuses, a changed kind or a label that clashes keeps the last declaration, and says why once.
   */
  const reconfigure = async (target: WatchTarget) => {
    const { workflow } = target;
    const reread = options.rereadWatch;
    if (reread === undefined) return;
    const keep = (why: string) => {
      if (keeping.get(workflow) === why) return;
      keeping.set(workflow, why);
      print(errorLine(workflow, `workflow '${workflow}' keeps its watch config: ${why}`, now()));
    };
    let next: WatchDeclaration | { refused: string };
    try {
      next = await reread(workflow);
    } catch (error) {
      next = { refused: messageOf(error) };
    }
    const dispatcher = set.get(workflow)?.dispatcher;
    if (dispatcher === undefined || set.get(workflow)?.target !== target) return;
    if ('refused' in next) return keep(next.refused);
    if (next.kind !== target.kind) {
      const now =
        next.kind === 'tick' ? 'runs on a schedule' : next.kind === 'pr' ? 'polls pull requests' : 'polls tickets';
      return keep(`it now ${now}: unwatch and watch it again`);
    }
    target.harnessKeys = next.harnessKeys ?? [];
    target.aliasKeys = next.aliasKeys ?? [];
    const ignorePrerequisites = next.ignorePrerequisites === true;
    const labelChanged = next.label !== target.label;
    if (
      !labelChanged &&
      next.everyMs === target.everyMs &&
      next.maxConcurrentRuns === target.maxConcurrentRuns &&
      ignorePrerequisites === (target.ignorePrerequisites === true)
    ) {
      keeping.delete(workflow);
      return;
    }
    if (labelChanged) {
      const moved = watchedTargets().map((each) => (each === target ? { ...each, label: next.label } : each));
      const clash = labelClash(moved);
      if (clash !== undefined) return keep(clash);
      const refused = claim(labelsOf(moved));
      if (refused !== undefined) return keep(refused);
    }
    keeping.delete(workflow);
    target.label = next.label;
    target.everyMs = next.everyMs;
    target.maxConcurrentRuns = next.maxConcurrentRuns;
    if (ignorePrerequisites) target.ignorePrerequisites = true;
    else delete target.ignorePrerequisites;
    if (labelChanged) target.store.relabel(next.label);
    dispatcher.configure({
      label: target.label,
      maxConcurrentRuns: target.maxConcurrentRuns,
      waitingRecheckMs: target.everyMs,
      ignorePrerequisites,
    });
    target.store.watched({ pid, everyMs: target.everyMs, maxConcurrentRuns: target.maxConcurrentRuns });
  };

  /** Adds `target` to the set and starts its first poll, which it returns. */
  const add = (target: WatchTarget): Promise<void> => {
    const { workflow } = target;
    target.store.watched({ pid, everyMs: target.everyMs, maxConcurrentRuns: target.maxConcurrentRuns });
    const poller = createPoller({
      targets: [target],
      timers,
      now,
      ...(policy ? { policy } : {}),
      onError: (_, error) => print(errorLine(workflow, error, now())),
      ...(options.rereadWatch === undefined ? {} : { refresh: reconfigure }),
    });
    const dispatcher = createDispatcher({
      workflow,
      usageLimitBackoffMs: (policy ?? DEFAULT_QUEUE_POLICY).usageLimitBackoffMs,
      portUnavailableBackoffMs: (policy ?? DEFAULT_QUEUE_POLICY).portUnavailableBackoffMs,
      label: target.label,
      maxConcurrentRuns: target.maxConcurrentRuns,
      branchPrefix: config.branchPrefix ?? DEFAULT_BRANCH_PREFIX,
      runsDir: runs,
      root: dirname(sailDir),
      store: target.store,
      ticketSource,
      codeHost,
      workspace,
      env: options.env,
      now,
      spawn: options.spawn ?? spawnRun,
      resume: options.resume ?? spawnResume,
      isAlive,
      onSettled: (settled) => print(settledLine(workflow, settled, now())),
      onError: (message) => print(errorLine(workflow, message, now())),
      onExit: kick,
      waitingRecheckMs: target.everyMs,
      ignorePrerequisites: target.ignorePrerequisites === true,
      machineDir: dirname(options.registryDir),
      harnessKeys: () => target.harnessKeys ?? [],
      aliasKeys: () => target.aliasKeys ?? [],
      repository: options.entry.name,
      paused: () => configProblem !== undefined,
      pullBlocked: () => notFastForwarded,
      onHeld: () => {
        fastForwardAsked = true;
        kick();
      },
      ...(options.sail === undefined ? {} : { sail: options.sail }),
    });
    set.set(workflow, { target, poller, dispatcher });
    const first = poller.start();
    // A first poll that has settled asks for a tick, so a ready workflow dispatches while another's first poll is
    // still out. It is not `kick()`: in a `watch` command the tick that applies it is in flight and dispatches the new
    // workflow itself, and `kick()` would add a second tick at the same instant.
    void first.then(
      () => {
        if (ticking === undefined) schedule(0);
      },
      () => {},
    );
    return first;
  };

  /**
   * Takes `workflow` out of the set. Its poller is dropped, so a poll still waiting on the provider records nothing:
   * this workflow's queue store is let go, and a later `watch` of it, or the next watcher, opens the queue afresh.
   */
  const remove = (workflow: string) => {
    stalled.delete(workflow);
    const watched = set.get(workflow);
    if (watched === undefined) return;
    set.delete(workflow);
    watched.poller.drop();
    watched.target.store.unwatched(pid);
  };

  const finish = () => {
    if (stopped) return;
    stopped = true;
    try {
      if (timer !== undefined) timers.clear(timer);
      for (const workflow of watching()) {
        try {
          remove(workflow);
        } catch (error) {
          print(errorLine(workflow, error, now()));
        }
      }
      clearWatcher(options.registryDir, options.entry.name, pid);
    } finally {
      try {
        release?.();
      } finally {
        resolveDone();
      }
    }
  };

  /** The status of the run `runId`, `<status>[ <stop reason>]`, or undefined when it has none. */
  const runStatus = (runId: string): { status: string; said: string } | undefined => {
    try {
      const { status, stopReason } = readStatus(join(runs, runId));
      return { status, said: stopReason === undefined ? status : `${status} ${stopReason}` };
    } catch {
      return undefined;
    }
  };

  /** Applies a queue command to the watched workflow `target`'s queue, or throws why it can't. */
  const edit = async (target: WatchTarget, command: Extract<Command, { op: 'add' | 'requeue' | 'drop' | 'move' }>) => {
    const { store } = target;
    const itemOf = (key: string): QueueItem | undefined => store.snapshot().items.find((item) => item.dedupKey === key);
    if (command.op === 'add') {
      if (target.kind !== 'ticket') throw new Error(addsNoTicket(target.workflow));
      const force = command.force === true;
      const resolved = await resolveSource({ ref: command.ticketKey, ticketSource, label: target.label, force });
      if ('refused' in resolved) throw new Error(resolved.refused);
      const taken = itemOf(dedupKey({ kind: 'ticket', ticketKey: resolved.ticketKey }));
      if (taken !== undefined && taken.state !== 'done') return;
      store.add([resolved.ticket], { forced: force });
      return;
    }
    if (command.op === 'move') {
      const to = command.before !== undefined ? { before: command.before } : { after: command.after ?? '' };
      store.move(command.dedupKey, to, 'moved by hand');
      return;
    }
    const item = itemOf(command.dedupKey);
    if (command.op === 'drop') {
      if (item === undefined) return;
      if (item.state === 'dispatched') {
        const runId = item.runId ?? '';
        throw new Error(`${item.dedupKey} can't be dropped: its run ${runId} has not ended: sail stop ${runId} first`);
      }
      store.drop(item.dedupKey, 'dropped by hand');
      return;
    }
    if (item === undefined) throw new Error(`${target.workflow}'s queue has no item ${command.dedupKey}`);
    if (item.state === 'queued') return;
    const run = item.runId === undefined ? undefined : runStatus(item.runId);
    if (
      (item.state === 'parked' || item.state === 'failed') &&
      (run?.status === 'suspended' || run?.status === 'running')
    ) {
      const runId = item.runId ?? '';
      throw new Error(
        `${item.dedupKey} can't be requeued: its run ${runId} is ${run.said}, and holds its branch: sail resume ${runId} or sail stop ${runId} first`,
      );
    }
    store.requeue(item.dedupKey, 'requeued by hand');
  };

  const apply = async (command: Command) => {
    if (stopped) throw new Error('the watcher is stopping');
    if (command.op === 'poll') {
      const watched = set.get(command.workflow);
      if (watched === undefined) throw new Error(`not watching workflow '${command.workflow}'`);
      watched.poller.apply(command);
      return;
    }
    if (command.op === 'watch') {
      const targets = await open(command.workflows);
      if ('refused' in targets) throw new Error(targets.refused);
      if (targets.length === 0) return;
      const refused = claim(labelsOf([...watchedTargets(), ...targets]));
      if (refused !== undefined) throw new Error(refused);
      await addAll(targets);
      print(setLine(watching(), now()));
      return;
    }
    if (command.op === 'add' || command.op === 'requeue' || command.op === 'drop' || command.op === 'move') {
      const watched = set.get(command.workflow);
      if (watched === undefined) throw new Error(`not watching workflow '${command.workflow}'`);
      await edit(watched.target, command);
      return;
    }
    const leaving = command.workflows.filter((workflow) => set.has(workflow));
    if (leaving.length === 0) return;
    for (const workflow of leaving) {
      remove(workflow);
    }
    // An empty set stops the watcher once the whole drain is applied, so a `watch` dropped after this command still
    // counts: the set it leaves is the one that decides.
    if (set.size === 0) return;
    print(setLine(watching(), now()));
    claim(labelsOf(watchedTargets()));
  };

  const tick = async (): Promise<void> => {
    if (stopped) return;
    if (ticking !== undefined) {
      again = true;
      return ticking;
    }
    ticking = (async () => {
      try {
        if (!starting) {
          const why = lost();
          if (why !== undefined) {
            print(errorLine(undefined, why, now()));
            finish();
            return;
          }
          const drained = await drainCommands(runs, apply);
          for (const rejected of drained.rejected) print(errorLine(undefined, rejected.reason, now()));
          if (set.size === 0) {
            print(setLine([], now()));
            finish();
            return;
          }
        }
        await recheck();
        fastForward();
        for (const [workflow, watched] of [...set]) {
          if (stopped) break;
          try {
            const { target } = watched;
            if (target.kind === 'tick') {
              const holding = target.store.stalledTick(target.everyMs);
              if (holding === undefined) stalled.delete(workflow);
              else if (stalled.get(workflow) !== holding.dedupKey) {
                stalled.set(workflow, holding.dedupKey);
                const since = target.store.snapshot().polling.lastTickAt ?? '';
                print(stalledLine(workflow, holding, target.everyMs, since, now()));
              }
            }
            await watched.dispatcher.tick();
          } catch (error) {
            print(errorLine(workflow, error, now()));
          }
        }
      } catch (error) {
        print(errorLine(undefined, error, now()));
      }
    })();
    await ticking;
    ticking = undefined;
    const soon = again;
    again = false;
    schedule(soon ? 0 : tickMs);
  };

  // The queues are leased before any of them is opened, so a second watcher here never reads or writes one.
  const leaseDir = join(runs, QUEUE_LEASE_DIR);
  const holder = { runId: `watcher-${pid}`, runDir: leaseDir, pid };
  let leased: ReturnType<typeof takeLease>;
  try {
    leased = takeLease(leaseDir, QUEUE_LEASE.remote, QUEUE_LEASE.branch, holder, now());
  } catch (error) {
    return { refused: `the watcher's lease in ${leaseDir} can't be taken: ${messageOf(error)}` };
  }
  if (!leased.leased) {
    const { pid: held, takenAt } = leased.holder;
    return { refused: `a watcher for '${options.entry.name}' already runs here (pid ${held}, since ${takenAt})` };
  }
  release = () => {
    releaseLease(leaseDir, QUEUE_LEASE.remote, QUEUE_LEASE.branch, holder.runId);
  };
  const refuse = (refusal: { refused: string }) => {
    release?.();
    return refusal;
  };
  try {
    const targets = await open(options.workflows);
    if ('refused' in targets) return refuse(targets);
    if (targets.length === 0) return refuse({ refused: 'name at least one workflow to watch' });
    clearCommands(runs);
    const refused = claim(labelsOf(targets));
    if (refused !== undefined) return refuse({ refused });
    await addAll(targets);
    print(setLine(watching(), now()));
    try {
      const swept = await workspace.sweep(runs);
      if (swept.paths.length > 0) print(sweptLine(swept.paths.length, now()));
      for (const { path, reason } of swept.failed) {
        const result = existsSync(path) ? 'was not removed' : 'was removed, but its release failed';
        print(errorLine(undefined, `the workspace ${path} of an ended run ${result}: ${reason}`, now()));
      }
    } catch (error) {
      print(errorLine(undefined, `the worktrees of ended runs were not swept: ${messageOf(error)}`, now()));
    }
    starting = false;
    schedule(tickMs);
  } catch (error) {
    try {
      finish();
    } catch {
      // Cleanup must not replace the error that prevented startup.
    }
    throw error;
  }

  return {
    done,
    async stop() {
      if (ticking !== undefined) await ticking;
      finish();
    },
    watching,
  };
}
