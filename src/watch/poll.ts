// Polling: each watched workflow's designated tickets, or designated pull requests, on a timer of its own, into its
// queue. A workflow polls the one kind its intake accepts: tickets through the TicketSource, pull requests through the
// CodeHost, one queue item per pull request and head sha (14.2's D9).
//
// - A provider that refuses the credentials (401 or 403) pauses that workflow's timed polls instead of retrying them:
//   retrying would only hammer the provider. A `poll` command or a watcher restart tries again, and a poll that succeeds
//   clears the pause (DECISIONS D8). Any other failure backs off, never more often than `every`.
// - The answer is checked and filtered again: a repository's own adapter is untrusted code, so one that over-answers
//   still can't queue a started or undesignated ticket (D10), or a draft, closed or unlabelled pull request.
// - A poll that finds a ticket already queued at another priority updates the item and its place in the queue's order.
// - One poll at a time per workflow: a poll asked for while one is in flight joins it (D11).
// - Before each poll the poller's `refresh` may change the target, as a re-read watch declaration does.
// - A poll that throws, as a queue write on a full disk does, is retried at the backoff all the same. `pollNow` rejects
//   with it, and a poll nobody awaits (a timer's, a command's, the start's) hands it to `onError`, never to an unhandled
//   rejection, which would end the watcher.
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { type ProjectConfig, readConfig } from '../engine/config';
import { type LoadedWorkflow, loadWorkflow } from '../engine/load-workflow';
import { runsDir } from '../engine/run-dir';
import { parseEvery, pollKind, watchLabel, watchProblem } from '../engine/watchable';
import { packageOption, resolveWorkflowPackage } from '../engine/workflow-package';
import type { QueueEvent } from '../events/types';
import type { CodeHost } from '../ports/code-host';
import { PortError } from '../ports/errors';
import { holdsLabel } from '../ports/labels';
import type { TicketSource } from '../ports/ticket-source';
import { PullRequest, Ticket } from '../ports/types';
import type { WorkspacePort } from '../ports/workspace';
import type { SourceKind } from '../sdk/intake';
import { aliasKeysOf, type HoldTarget, harnessKeysOf } from './holds';
import type { Command } from './inbox';
import { DEFAULT_QUEUE_POLICY, openQueue, type QueuePolicy, type QueueStore } from './queue-store';

/**
 * What a watched workflow declares: the kind of source it polls, the label it polls for, how often, and how many of its
 * runs may run at once.
 */
export interface WatchDeclaration {
  workflow: string;
  /** Tickets through the TicketSource, or pull requests through the CodeHost: the one its intake accepts. */
  kind: SourceKind;
  label: string;
  everyMs: number;
  maxConcurrentRuns: number;
  /** The harness keys its agent steps reach: a usage-limit hold on one holds its dispatch. None when left out. */
  harnessKeys?: string[];
  /** The ordered keys of each agent step's model alias, its first model's then each backup's. None when left out. */
  aliasKeys?: HoldTarget[][];
  /** Its tickets don't wait on open prerequisites. */
  ignorePrerequisites?: boolean;
}

/** The parts of the config a watch declaration reads: with no `models` or `adapters`, it reaches no harness key. */
export type WatchConfig = Pick<ProjectConfig, 'label'> &
  Partial<Pick<ProjectConfig, 'models' | 'adapters' | 'workflowPackage'>>;

/** One watched workflow, ready to poll. */
export interface WatchTarget extends WatchDeclaration {
  ticketSource: TicketSource;
  codeHost: CodeHost;
  store: QueueStore;
}

export interface ReadWatchOptions {
  sailDir: string;
  config: WatchConfig;
  /** The workflow's name. */
  name: string;
  /** The repository's root, which a relative workflow package path resolves against. `dirname(sailDir)` when left out. */
  root?: string;
}

/** Loads workflow `name` and reads its watch declaration. A workflow that won't load, or isn't watched, refuses. */
export async function readWatch(options: ReadWatchOptions): Promise<WatchDeclaration | { refused: string }> {
  const { sailDir, name } = options;
  const workflowPackage = resolveWorkflowPackage(options.config, options.root ?? dirname(sailDir));
  if ('refused' in workflowPackage) return workflowPackage;
  const loaded = await loadWorkflow(sailDir, name, packageOption(workflowPackage));
  if ('refused' in loaded) return loaded;
  return declaration(name, loaded, options.config);
}

/** The watch declaration of a loaded workflow, or a refusal: it declares no watch, or a broken one. */
function declaration(
  name: string,
  loaded: LoadedWorkflow,
  config: WatchConfig,
): WatchDeclaration | { refused: string } {
  const { workflow } = loaded;
  const { models, adapters } = config;
  if (workflow.watch === undefined && workflow.schedule === undefined) {
    return { refused: `workflow '${name}' isn't watched: it declares no watch or schedule` };
  }
  const everyMs = parseEvery((workflow.watch ?? workflow.schedule)?.every);
  const problem = watchProblem(workflow);
  const { maxConcurrentRuns } = workflow;
  if (problem !== undefined || everyMs === undefined || maxConcurrentRuns === undefined) {
    return { refused: `workflow '${name}' ${problem}` };
  }
  // A scheduled workflow polls no provider, so it has no label: its poll is a clock check.
  const scheduled = workflow.schedule !== undefined;
  return {
    workflow: name,
    kind: scheduled ? 'tick' : pollKind(workflow),
    label: scheduled ? '' : watchLabel(workflow, config),
    everyMs,
    maxConcurrentRuns,
    harnessKeys: models === undefined || adapters === undefined ? [] : harnessKeysOf(loaded, { models, adapters }),
    aliasKeys: models === undefined || adapters === undefined ? [] : aliasKeysOf(loaded, { models, adapters }),
    ...(workflow.ignorePrerequisites === true ? { ignorePrerequisites: true } : {}),
  };
}

/**
 * Loads every workflow under `<sailDir>/workflows/`, in name order, and reads the watch declaration of each that
 * declares one. One that won't load, or declares a broken watch, refuses.
 */
export async function readWatches(options: {
  sailDir: string;
  config: WatchConfig;
  root?: string;
}): Promise<{ watches: WatchDeclaration[] } | { refused: string }> {
  const { sailDir, config } = options;
  const workflowPackage = resolveWorkflowPackage(config, options.root ?? dirname(sailDir));
  if ('refused' in workflowPackage) return workflowPackage;
  const root = join(sailDir, 'workflows');
  const names = existsSync(root)
    ? readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort()
    : [];
  const watches: WatchDeclaration[] = [];
  for (const name of names) {
    const loaded = await loadWorkflow(sailDir, name, packageOption(workflowPackage));
    if ('refused' in loaded) return loaded;
    if (loaded.workflow.watch === undefined && loaded.workflow.schedule === undefined) continue;
    const watch = declaration(name, loaded, config);
    if ('refused' in watch) return watch;
    watches.push(watch);
  }
  return { watches };
}

export interface CommittedWatches {
  /** The workflow's watch declaration as the default branch's tip commits it, or why it can't be read. */
  read(name: string): Promise<WatchDeclaration | { refused: string }>;
  /** The `project.yaml` the default branch's tip commits, which names the workflow package a read resolves, or undefined. */
  config(): Promise<ProjectConfig | undefined>;
  /** Removes the scratch directory the last read kept. */
  dispose(): void;
}

/** A hash of every file under `dir`: its relative path and bytes, in path order. */
function hashTree(dir: string): string {
  const hash = createHash('sha256');
  const walk = (path: string) => {
    const entries = readdirSync(join(dir, path), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const entry of entries) {
      const relative = join(path, entry.name);
      if (entry.isDirectory()) walk(relative);
      else if (entry.isFile())
        hash
          .update(`${relative}\0`)
          .update(readFileSync(join(dir, relative)))
          .update('\0');
    }
  };
  walk('.');
  return hash.digest('hex');
}

/**
 * Reads workflows' watch declarations from the `.sail/` committed at the default branch's tip, through the Workspace
 * port's `readTree`. The `.sail/` is loaded from a scratch directory of its own whenever its content changed, since a
 * module can't be imported afresh from a path already loaded; an unchanged one answers from the last load. Reads that
 * ask while one is in flight join it.
 */
export function committedWatches(options: {
  workspace: Pick<WorkspacePort, 'readTree'>;
  tmp?: string;
  /** The clone's root, which a relative workflow package path resolves against. */
  root?: string;
}): CommittedWatches {
  const { workspace } = options;
  type Loaded = {
    hash: string;
    scratch: string;
    where: string;
    sailDir: string;
    config: ProjectConfig;
    watches: Map<string, WatchDeclaration | { refused: string }>;
  };
  type Tree = Loaded | { refused: string };
  let loaded: Loaded | undefined;
  let reading: Promise<Tree> | undefined;
  const remove = (scratch: string) => rmSync(scratch, { recursive: true, force: true });

  const readTree = async (): Promise<Tree> => {
    const scratch = mkdtempSync(join(options.tmp ?? tmpdir(), 'sail-watch-'));
    try {
      const { sha } = await workspace.readTree(scratch, { paths: ['.sail'] });
      const where = `(in the .sail/ committed at ${sha.slice(0, 7)})`;
      const sailDir = join(scratch, '.sail');
      if (!existsSync(join(sailDir, 'project.yaml'))) {
        remove(scratch);
        return { refused: `the commit holds no .sail/project.yaml ${where}` };
      }
      const hash = hashTree(sailDir);
      if (loaded !== undefined && loaded.hash === hash) {
        remove(scratch);
        loaded.where = where;
        return loaded;
      }
      const config = readConfig(sailDir);
      if ('issues' in config) {
        remove(scratch);
        const [issue] = config.issues;
        return {
          refused: `${sha.slice(0, 7)}:.sail/project.yaml is invalid: ${issue?.message ?? 'see sail check'} ${where}`,
        };
      }
      const previous = loaded;
      loaded = { hash, scratch, where, sailDir, config, watches: new Map() };
      if (previous !== undefined) remove(previous.scratch);
      return loaded;
    } catch (error) {
      remove(scratch);
      return { refused: messageOf(error) };
    }
  };

  const current = (): Promise<Tree> => {
    reading ??= readTree().finally(() => {
      reading = undefined;
    });
    return reading;
  };

  return {
    async read(name) {
      const tree = await current();
      if ('refused' in tree) return tree;
      let watch = tree.watches.get(name);
      if (watch === undefined) {
        const read = await readWatch({
          sailDir: tree.sailDir,
          config: tree.config,
          name,
          ...(options.root === undefined ? {} : { root: options.root }),
        });
        watch = 'refused' in read ? { refused: `${read.refused} ${tree.where}` } : read;
        tree.watches.set(name, watch);
      }
      return watch;
    },
    async config() {
      const tree = await current();
      return 'refused' in tree ? undefined : tree.config;
    },
    dispose() {
      if (loaded !== undefined) remove(loaded.scratch);
      loaded = undefined;
    },
  };
}

export interface OpenWatchTargetOptions extends ReadWatchOptions {
  ticketSource: TicketSource;
  codeHost: CodeHost;
  now: () => Date;
  policy?: QueuePolicy;
  /** Hears each event the workflow's queue emits. */
  onEvent?: (event: QueueEvent) => void;
}

/** Loads workflow `name` and opens its queue. A workflow that won't load, or isn't watched, refuses. */
export async function openWatchTarget(options: OpenWatchTargetOptions): Promise<WatchTarget | { refused: string }> {
  const watch = await readWatch(options);
  if ('refused' in watch) return watch;
  const { now, policy, onEvent } = options;
  const store = openQueue({
    runsDir: runsDir(options.sailDir),
    workflow: watch.workflow,
    label: watch.label,
    now,
    ...(policy ? { policy } : {}),
    ...(onEvent ? { onEvent } : {}),
  });
  if ('refused' in store) return store;
  return { ...watch, ticketSource: options.ticketSource, codeHost: options.codeHost, store };
}

/** How a poll went. `dropped`: its poller was dropped while it waited for the provider, so its answer went unrecorded. */
export type PollOutcome = 'polled' | 'failed' | 'paused' | 'dropped';

const PAUSING: readonly string[] = ['unauthorized', 'forbidden'];

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The wait before the next poll after `failures` polls in a row failed: the backoff, never shorter than `every`. */
function retryInMs(target: Pick<WatchTarget, 'everyMs'>, failures: number, policy: QueuePolicy): number {
  const backoff = policy.pollBackoffMs;
  return Math.max(target.everyMs, backoff[Math.min(Math.max(0, failures - 1), backoff.length - 1)] ?? 0);
}

/** A ticket the queue can hold: one with a key, which its dedup key and queue.json need. */
const Answer = z.array(Ticket.extend({ ticketKey: z.string().min(1) }));

/** The tickets `listDesignated` answered, checked: an answer that isn't a list of tickets is a PortError. */
async function listDesignated(target: WatchTarget): Promise<Ticket[]> {
  const answer: unknown = await target.ticketSource.listDesignated(target.label);
  const parsed = Answer.safeParse(answer);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  const where = [issue?.path.join('.'), issue?.message].filter(Boolean).join(' ');
  throw new PortError('ticketSource', 'listDesignated', 'invalid', `the answer is not a list of tickets: ${where}`);
}

/** The pull requests `listDesignated` answered, checked: an answer that isn't a list of them is a PortError. */
async function listPullRequests(target: WatchTarget): Promise<PullRequest[]> {
  const answer: unknown = await target.codeHost.listDesignated(target.label);
  const parsed = z.array(PullRequest).safeParse(answer);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  const where = [issue?.path.join('.'), issue?.message].filter(Boolean).join(' ');
  throw new PortError('codeHost', 'listDesignated', 'invalid', `the answer is not a list of pull requests: ${where}`);
}

/**
 * Lists `target`'s designated sources, filters them again, and queues them: how many were found, and how many queued.
 * A designated pull request is open, no draft, and carries the label, whatever its case.
 */
async function pollSources(target: WatchTarget, now: () => Date): Promise<() => { found: number; added: number }> {
  // A scheduled workflow's poll is a clock check: no provider is asked, and a tick is queued only when one is due.
  if (target.kind === 'tick') {
    return () => {
      if (!target.store.tickDue(target.everyMs)) return { found: 0, added: 0 };
      return { found: 1, added: target.store.addTick(now().toISOString()) };
    };
  }
  if (target.kind === 'pr') {
    const answered = await listPullRequests(target);
    return () => {
      const prs = answered.filter((pr) => pr.state === 'open' && !pr.draft && holdsLabel(pr.labels, target.label));
      return { found: prs.length, added: target.store.addPullRequests(prs) };
    };
  }
  const answered = await listDesignated(target);
  return () => {
    const { ticketSource, label } = target;
    const tickets = answered.filter(
      (ticket) => ticketSource.isDesignated(ticket, label) && ticketSource.canPickUp(ticket),
    );
    return { found: tickets.length, added: target.store.add(tickets) };
  };
}

/**
 * Polls `target` once into its queue, and says how it went. When `dropped` says so once the provider has answered,
 * nothing is recorded: the queue store is no longer this poll's to write.
 */
export async function pollOnce(
  target: WatchTarget,
  now: () => Date,
  policy: QueuePolicy = DEFAULT_QUEUE_POLICY,
  dropped?: () => boolean,
): Promise<PollOutcome> {
  const started = now().getTime();
  let queue: () => { found: number; added: number };
  try {
    queue = await pollSources(target, now);
  } catch (error) {
    if (dropped?.()) return 'dropped';
    const code = error instanceof PortError ? error.code : undefined;
    const port = target.kind === 'pr' ? ('codeHost' as const) : ('ticketSource' as const);
    const failure = {
      port,
      adapter: target.kind === 'pr' ? target.codeHost.name : target.ticketSource.name,
      ...(code === undefined ? {} : { code }),
      message: messageOf(error),
    };
    if (code !== undefined && PAUSING.includes(code)) {
      target.store.pollFailed({ ...failure, paused: true });
      return 'paused';
    }
    const failures = target.store.snapshot().polling.failures + 1;
    target.store.pollFailed({ ...failure, paused: false, retryInMs: retryInMs(target, failures, policy) });
    return 'failed';
  }
  if (dropped?.()) return 'dropped';
  const { found, added } = queue();
  // A clock check that found nothing due says nothing and writes nothing: it runs every half minute at most.
  if (target.kind === 'tick' && added === 0) return 'polled';
  target.store.polled({
    kind: target.kind,
    found,
    added,
    durationMs: Math.max(0, now().getTime() - started),
  });
  return 'polled';
}

/** How the poller waits: `setTimeout` for the watcher, a fake in tests. */
export interface Timers {
  set(fn: () => unknown, ms: number): unknown;
  clear(handle: unknown): void;
}

export const systemTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** How often a scheduled workflow's clock is checked, at most. */
export const TICK_CHECK_MS = 30_000;

export interface Poller {
  /** Polls every target at once, then keeps each on its own timer. */
  start(): Promise<void>;
  /** Clears every timer. A poll in flight is still recorded, and not rescheduled. */
  stop(): void;
  /**
   * Stops for good, and a poll in flight records nothing when its answer comes: for a caller that lets the queue store
   * go, so that a store opened afresh on the same queue is the only one that writes it.
   */
  drop(): void;
  /** Polls the workflow now, paused or not, or joins its poll in flight. A workflow it doesn't poll throws. */
  pollNow(workflow: string): Promise<PollOutcome>;
  /**
   * Applies a command from the inbox: the poll starts, and a failure goes to `onError`. One for a workflow it doesn't
   * poll throws.
   */
  apply(command: Command): void;
}

export interface PollerOptions {
  targets: readonly WatchTarget[];
  timers: Timers;
  now: () => Date;
  policy?: QueuePolicy;
  /** Hears a poll nobody awaits that threw. Without it, the poller writes the error to stderr. */
  onError?: (workflow: string, error: unknown) => void;
  /**
   * Runs before each poll of a target, once for a poll that others join: it may change the target in place, as a
   * re-read watch declaration does. One that throws goes to `onError`, and the poll runs all the same. A tick
   * target's clock check runs it only when a tick is due.
   */
  refresh?: (target: WatchTarget) => Promise<void>;
}

export function createPoller(options: PollerOptions): Poller {
  const { targets, timers, now } = options;
  const policy = options.policy ?? DEFAULT_QUEUE_POLICY;
  const timer = new Map<string, unknown>();
  const inFlight = new Map<string, Promise<PollOutcome>>();
  let stopped = false;
  let dropped = false;

  const find = (workflow: string): WatchTarget => {
    const target = targets.find((each) => each.workflow === workflow);
    if (target === undefined) throw new Error(`not polling workflow '${workflow}'`);
    return target;
  };
  const clear = (target: WatchTarget) => {
    if (timer.has(target.workflow)) timers.clear(timer.get(target.workflow));
    timer.delete(target.workflow);
  };
  const schedule = (target: WatchTarget, outcome: PollOutcome) => {
    if (stopped || outcome === 'paused') return;
    // A tick target checks the clock at least every half minute, so a tick due is queued within that of its time.
    const interval = target.kind === 'tick' ? Math.min(target.everyMs, TICK_CHECK_MS) : target.everyMs;
    const ms = outcome === 'polled' ? interval : retryInMs(target, target.store.snapshot().polling.failures, policy);
    timer.set(
      target.workflow,
      timers.set(() => unawaited(target), ms),
    );
  };
  const poll = (target: WatchTarget): Promise<PollOutcome> => {
    const running = inFlight.get(target.workflow);
    if (running !== undefined) return running;
    clear(target);
    const refreshed = async (): Promise<PollOutcome> => {
      // A tick target is re-read only when a tick is due: its clock check runs every half minute, and a re-read fetches.
      const idle = target.kind === 'tick' && !target.store.tickDue(target.everyMs);
      if (options.refresh !== undefined && !idle) {
        try {
          await options.refresh(target);
        } catch (error) {
          options.onError?.(target.workflow, error);
        }
      }
      return dropped ? 'dropped' : pollOnce(target, now, policy, () => dropped);
    };
    const polling = refreshed().then(
      (outcome) => {
        inFlight.delete(target.workflow);
        schedule(target, outcome);
        return outcome;
      },
      (error: unknown) => {
        inFlight.delete(target.workflow);
        // The poll may have saved a pause before it threw, as when the pause's event couldn't be appended: honour it.
        schedule(target, target.store.snapshot().polling.paused === undefined ? 'failed' : 'paused');
        throw error;
      },
    );
    inFlight.set(target.workflow, polling);
    return polling;
  };
  /** Polls `target` for a caller that won't await it, and hands a failure to `onError`. */
  const unawaited = (target: WatchTarget): Promise<unknown> =>
    poll(target).catch((error: unknown) => {
      if (options.onError !== undefined) options.onError(target.workflow, error);
      else process.stderr.write(`sail: polling workflow '${target.workflow}' failed: ${messageOf(error)}\n`);
    });

  const poller: Poller = {
    async start() {
      stopped = false;
      await Promise.all(targets.map(unawaited));
    },
    stop() {
      stopped = true;
      for (const target of targets) clear(target);
    },
    drop() {
      dropped = true;
      poller.stop();
    },
    pollNow: (workflow) => poll(find(workflow)),
    apply(command) {
      if (command.op !== 'poll') throw new Error(`a poller applies poll commands, not ${command.op}`);
      void unawaited(find(command.workflow));
    },
  };
  return poller;
}
