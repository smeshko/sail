// The index message, made into what the sidebar, the list and the queue view show: every repository with its workflows, each with its
// runs newest first and its queue's counts (waiting, running, failed, parked), last poll, pause, hold and offers, and every watched workflow's queue. It reads only the index the server streams, which already carries each run's
// summary and each repository's queues, so nothing here opens a run. Nothing here names a stage, a workflow or a
// repository: they all come from the index.
import type { QueueItem, QueueItemState } from '../../watch/queue-store';
import type { IndexRepo, RunItem } from '../files';
import type { QueueOffers, RepoOffers } from '../offers';
import type { QueueWatch, WatchState } from '../watch-state';
import type { OfferSource } from './action-registry';
import { dayOf, dayOfMs } from './format';

/** One run as the list shows it. */
export interface ListRun {
  runId: string;
  workflow?: string;
  ticketKey?: string;
  /** The pull request's number, for a run started from a pull request. */
  pr?: number;
  /** When the tick fell due, for a run of a scheduled workflow: an ISO time. */
  dueAt?: string;
  title?: string;
  /** The ticket the run's work belongs to: its ticket source's, or the key its pull request's intake recorded. */
  ofTicket?: string;
  /** Set once the run has ended and a pull request was merged in it. */
  merged?: true;
  /** The summary's message: why the run ended as it did. */
  message?: string;
  /** The summary's hand-over: the run's workflow gave it to a person, which is no real failure. */
  handOver?: { reason: string; nextStep?: string };
  status: string;
  stalled?: string;
  stopReason?: string;
  startedAt?: string;
  durationMs?: number;
  costUsd?: number;
  problem?: string;
}

/**
 * One workflow of a repository as the list shows it: its runs newest first and its queue when it has one. The queue's
 * `running`, `failed` and `parked` are set only above 0; a watched workflow with no queue view has `{ waiting: 0 }`.
 */
export interface ListWorkflow {
  name: string;
  runs: ListRun[];
  queue?: {
    waiting?: number;
    running?: number;
    failed?: number;
    parked?: number;
    lastPolledAt?: string;
    paused?: { port: string; adapter: string; message: string };
    held?: { until?: string; reason: string };
    problem?: string;
    offers?: QueueOffers;
  };
  /**
   * Its watch state from the live watcher, with why it isn't watched: its queue view's, else `watched` while it is in the
   * watch set, else none for a workflow with runs alone. Its Watch or Unwatch comes from the repository's offers.
   */
  watch?: { state: WatchState; why?: string };
}

/** One repository as the list shows it: `live` while any of its runs runs, and its runs by workflow. */
export interface ListRepo {
  name: string;
  remote: string | null;
  problem?: string;
  live: boolean;
  runs: ListRun[];
  workflows: ListWorkflow[];
  /** The workflows the repository's live watcher watches, or absent while none runs in this clone. */
  watching?: string[];
  /** What the repository offers: its watch set, and each workflow's watch or unwatch. */
  offers?: RepoOffers;
}

/** The workflow a run ran, without its version: `name@3` is `name`. A run that names none is `unknown`. */
export function workflowOf(run: Pick<ListRun, 'workflow'>): string {
  return run.workflow?.replace(/@\d+$/, '') || 'unknown';
}

/** The run's status: its STATUS when it can be read, else its summary's, else `unknown`. */
export function statusOf(run: RunItem): string {
  return run.status?.status ?? run.summary?.status ?? 'unknown';
}

/** The run's stop reason, from STATUS or the summary. */
export function stopReasonOf(run: RunItem): string | undefined {
  return run.status?.stopReason ?? run.summary?.stopReason;
}

/** `runs` newest first: by `startedAt`, then by id, both descending. A run with no start time comes last. */
export function newestFirst<T extends { runId: string; startedAt?: string | undefined }>(runs: readonly T[]): T[] {
  return [...runs].sort((a, b) => {
    if (a.startedAt !== b.startedAt) {
      if (a.startedAt === undefined) return 1;
      if (b.startedAt === undefined) return -1;
      return a.startedAt < b.startedAt ? 1 : -1;
    }
    return a.runId < b.runId ? 1 : a.runId > b.runId ? -1 : 0;
  });
}

const byName = <T extends { name: string }>(repos: readonly T[]): T[] =>
  [...repos].sort((a, b) => (a.name < b.name ? -1 : Number(a.name > b.name)));

/** The first of `titles` that says something. */
const firstTitle = (...titles: (string | undefined)[]) =>
  titles.find((title) => title !== undefined && title.trim() !== '');

/** The title of each queue item that started a run, by that run's id. */
const queuedTitles = (repo: IndexRepo): Map<string, string> =>
  new Map(
    repo.queues.flatMap((view) =>
      (view.queue?.items ?? []).flatMap((item) =>
        item.runId === undefined ? [] : [[item.runId, item.title] as const],
      ),
    ),
  );

/**
 * A run as the list shows it. Its title is its ticket's from the summary, else the one its intake wrote, as a
 * pull-request run's and a seeded run's is, else that of the queue item that started it, known before the intake ends.
 */
function listRun(run: RunItem, now: number, queued: ReadonlyMap<string, string>): ListRun {
  const status = statusOf(run);
  const row: ListRun = { runId: run.runId, status };
  const { summary } = run;
  // A pull-request run has no ticket key: its list row reads its pull request's number.
  const keyOf = (source: { kind: string; ticketKey?: string } | undefined) =>
    source?.kind === 'ticket' ? source.ticketKey : undefined;
  const ticketKey = keyOf(summary?.source) ?? keyOf(run.source);
  const prOf = (source: { kind: string; number?: number } | undefined) =>
    source?.kind === 'pr' ? source.number : undefined;
  const pr = prOf(summary?.source) ?? prOf(run.source);
  const dueAtOf = (source: { kind: string; dueAt?: string } | undefined) =>
    source?.kind === 'tick' ? source.dueAt : undefined;
  const dueAt = dueAtOf(summary?.source) ?? dueAtOf(run.source);
  const startedAt = run.startedAt ?? summary?.startedAt;
  const stopReason = stopReasonOf(run);
  const started = startedAt === undefined ? Number.NaN : Date.parse(startedAt);
  const running = status === 'running' && !Number.isNaN(started);
  const durationMs = running ? Math.max(0, now - started) : summary?.durationMs;
  const facts = {
    workflow: run.workflow ?? summary?.workflow,
    ticketKey,
    pr,
    dueAt,
    title: firstTitle(summary?.ticket?.title, run.title, queued.get(run.runId)),
    stopReason,
    ofTicket: run.ofTicket,
    merged: run.merged,
    message: summary?.message,
    handOver: summary?.handOver,
    startedAt,
    durationMs,
    costUsd: summary?.totals.usage.costUsd,
    problem: run.problem,
    stalled: status === 'running' ? summary?.stalled?.[0]?.key : undefined,
  };
  for (const [field, value] of Object.entries(facts)) {
    if (value !== undefined) (row as unknown as Record<string, unknown>)[field] = value;
  }
  return row;
}

/** A repository's workflows by name: those its runs ran and those it has a queue for. */
function workflows(repo: IndexRepo, runs: readonly ListRun[]): ListWorkflow[] {
  const watched = repo.watching?.workflows ?? [];
  const names = new Set([...runs.map(workflowOf), ...repo.queues.map((view) => view.workflow), ...watched]);
  return byName([...names].map((name) => ({ name }))).map(({ name }) => {
    const workflow: ListWorkflow = { name, runs: runs.filter((run) => workflowOf(run) === name) };
    const view = repo.queues.find((each) => each.workflow === name);
    if (view !== undefined) {
      // A queue that can't be read has nothing to count: its problem is listed in place of its counts.
      if (view.problem !== undefined) workflow.queue = { problem: view.problem };
      else {
        const items = view.queue?.items ?? [];
        const count = (state: QueueItemState) => items.filter((item) => item.state === state).length;
        const queue: NonNullable<ListWorkflow['queue']> = { waiting: count('queued') };
        for (const [field, state] of [
          ['running', 'dispatched'],
          ['failed', 'failed'],
          ['parked', 'parked'],
        ] as const) {
          if (count(state) > 0) queue[field] = count(state);
        }
        const polling = view.queue?.polling;
        if (polling?.lastPolledAt !== undefined) queue.lastPolledAt = polling.lastPolledAt;
        if (polling?.paused !== undefined) {
          const { port, adapter, message } = polling.paused;
          queue.paused = { port, adapter, message };
        }
        if (view.queue?.held !== undefined) {
          const { until, reason } = view.queue.held;
          queue.held = until === undefined ? { reason } : { until, reason };
        }
        workflow.queue = queue;
      }
      if (view.offers !== undefined) workflow.queue.offers = view.offers;
    }
    if (view !== undefined) workflow.watch = view.watch.state === 'watched' ? { state: 'watched' } : view.watch;
    else if (watched.includes(name)) {
      workflow.watch = { state: 'watched' };
      workflow.queue = { waiting: 0 };
    }
    return workflow;
  });
}

/** The list's repositories: every repository by name, each with its runs newest first, also by workflow. `now` is ms since the epoch. */
export function listRepos(index: readonly IndexRepo[], now: number): ListRepo[] {
  return byName(index).map((repo) => {
    const queued = queuedTitles(repo);
    const runs = newestFirst(repo.runs.map((run) => listRun(run, now, queued)));
    const entry: ListRepo = {
      name: repo.name,
      remote: repo.remote,
      live: runs.some((run) => run.status === 'running'),
      runs,
      workflows: workflows(repo, runs),
    };
    if (repo.problem !== undefined) entry.problem = repo.problem;
    if (repo.watching !== undefined) entry.watching = repo.watching.workflows;
    if (repo.offers !== undefined) entry.offers = repo.offers;
    return entry;
  });
}

/** The states in the order the queue view lists them: what is running now comes first. */
export const QUEUE_STATES: readonly QueueItemState[] = ['dispatched', 'queued', 'failed', 'parked', 'done'];

/** A queue item, and whether its run is one the list shows so the queue view can open it. */
export type PanelItem = QueueItem & { runListed: boolean };

/** One watched workflow's queue in one repository. */
export interface QueuePanel {
  repo: string;
  workflow: string;
  queue?: QueuePanelFile;
  problem?: string;
  counts: Record<QueueItemState, number>;
  items: PanelItem[];
  /** The workflow's watch state from the live watcher, and why it isn't watched. */
  watch: QueueWatch;
  /** What the queue offers: its own actions and each item's. */
  offers?: QueueOffers;
  /** What its repository offers: the workflow's watch and unwatch among them. */
  repoOffers?: RepoOffers;
}

/** The offers of `panel`, as a source the registry reads them from. */
export const panelSource = (panel: QueuePanel): OfferSource => ({
  index: [{ name: panel.repo, queues: [{ workflow: panel.workflow, offers: panel.offers }], offers: panel.repoOffers }],
});

export type QueuePanelFile = Omit<NonNullable<IndexRepo['queues'][number]['queue']>, 'items'>;

/** One panel per repository and watched workflow, by repository name. None when no repository has a queue. */
export function queuePanels(index: readonly IndexRepo[]): QueuePanel[] {
  return byName(index).flatMap((repo) =>
    repo.queues.map((view) => {
      const listed = new Set(repo.runs.map((run) => run.runId));
      const items = QUEUE_STATES.flatMap((state) =>
        (view.queue?.items ?? [])
          .filter((item) => item.state === state)
          .map((item) => ({
            ...item,
            runListed: item.runId !== undefined && listed.has(item.runId),
          })),
      );
      const counts = Object.fromEntries(
        QUEUE_STATES.map((state) => [state, items.filter((item) => item.state === state).length]),
      ) as Record<QueueItemState, number>;
      const panel: QueuePanel = { repo: repo.name, workflow: view.workflow, counts, items, watch: view.watch };
      if (view.queue !== undefined) {
        const { items: _, ...file } = view.queue;
        panel.queue = file;
      }
      if (view.problem !== undefined) panel.problem = view.problem;
      if (view.offers !== undefined) panel.offers = view.offers;
      if (repo.offers !== undefined) panel.repoOffers = repo.offers;
      return panel;
    }),
  );
}

/** What the workflow polls, from the last `queue:polled` event of its queue's events. */
export function pollKind(events: readonly { type: string }[]): 'ticket' | 'pr' | 'tick' | undefined {
  const kind = (events.findLast((event) => event.type === 'queue:polled') as { kind?: unknown } | undefined)?.kind;
  return kind === 'ticket' || kind === 'pr' || kind === 'tick' ? kind : undefined;
}

/** What the runs that started today cost, summed, and their count. */
export interface TodayCost {
  usd: number;
  runs: number;
}

/**
 * Today's cost across every repository: the sum of `costUsd` and the count of the runs whose `startedAt` falls on the
 * local day of `clock.now` (ms since the epoch, `clock.tz` minutes east of UTC). A run with no cost counts as $0.
 */
export function todayCost(
  repos: readonly { runs: readonly { startedAt?: string | undefined; costUsd?: number | undefined }[] }[],
  clock: { now: number; tz: number },
): TodayCost {
  const today = dayOfMs(clock.now, clock.tz);
  let usd = 0;
  let runs = 0;
  for (const repo of repos) {
    for (const run of repo.runs) {
      if (dayOf(run.startedAt, clock.tz) !== today) continue;
      runs += 1;
      usd += run.costUsd ?? 0;
    }
  }
  return { usd, runs };
}
