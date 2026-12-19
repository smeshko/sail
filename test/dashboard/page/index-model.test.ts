// The list's repositories and runs and the queue panel's model, from the index alone (D8, D9). The input is `index()`
// of the seeded fixtures: the very object the index stream sends, built server-side in the test.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { index } from '../../../src/dashboard/files';
import type { QueueOffers } from '../../../src/dashboard/offers';
import { listRepos, pollKind, queuePanels, todayCost, workflowOf } from '../../../src/dashboard/page/index-model';
import type { QueueWatch } from '../../../src/dashboard/watch-state';
import {
  FAKE_2_ID,
  FAKE_3_ID,
  GOLDEN_RUN_ID,
  type Machine,
  QUEUE_WORKFLOW,
  RUNNING_ID,
  runningCopy,
  seedFixtures,
} from '../../helpers/dashboard';
import { FAKE_4_ID } from '../../helpers/review-fixture';

let m: Machine;
beforeEach(() => {
  m = seedFixtures();
});
afterEach(() => m.remove());

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const PAGE = join(import.meta.dir, '..', '..', '..', 'src', 'dashboard', 'page');
/** The names the fixtures give stages, workflows and repositories: no model may hold one. */
const NAMES = [
  'alpha',
  'beta',
  'ticket-to-pr',
  'spec',
  'implement',
  'tests',
  'self-review',
  'describe',
  'open',
  'lint',
];
const named = (file: string) => {
  const source = readFileSync(join(PAGE, file), 'utf8');
  return NAMES.filter((name) => new RegExp(`['"\`]${name}(['"\`#/:])`).test(source));
};

test('listRepos lists alpha then beta, each run newest first with its status, stop reason, duration and cost, and neither model names a fixture', () => {
  const repos = listRepos(index(m.registryDir), NOW);
  expect(repos.map((repo) => [repo.name, repo.remote, repo.live, repo.problem])).toEqual([
    ['alpha', 'https://example.com/alpha.git', false, undefined],
    ['beta', 'https://example.com/beta.git', false, undefined],
  ]);
  const rows = repos.flatMap((repo) =>
    repo.runs.map((run) => [
      repo.name,
      run.runId,
      run.ticketKey,
      run.status,
      run.stopReason,
      run.durationMs,
      run.costUsd,
    ]),
  );
  expect(rows).toEqual([
    ['alpha', GOLDEN_RUN_ID, 'FAKE-1', 'completed', undefined, 16_600, 1.35],
    ['alpha', FAKE_2_ID, 'FAKE-2', 'failed', 'stage_error', 4900, 0.3625],
    ['beta', FAKE_3_ID, 'FAKE-3', 'suspended', 'budget_exceeded', 6200, 1.0625],
    ['beta', FAKE_4_ID, 'FAKE-4', 'completed', undefined, 10_000, 0.12],
  ]);
  expect(repos[1]?.runs[0]).toMatchObject({
    title: 'Escape <b>this</b> & "that"',
    workflow: 'ticket-to-pr@1',
    startedAt: '2026-09-24T11:00:00.000Z',
  });
  expect([...named('index-model.ts'), ...named('attention.ts')]).toEqual([]);
});

test('only running runs carry the first stalled key in the list', () => {
  const repos = index(m.registryDir);
  const run = repos[0]?.runs.find((run) => run.runId === GOLDEN_RUN_ID);
  if (!run?.summary) throw new Error('missing fixture summary');
  run.summary.stalled = [{ key: 'spec#1', since: '2026-10-01T12:00:00.000Z' }];
  expect(listRepos(repos, NOW)[0]?.runs[0]?.stalled).toBeUndefined();
  run.status = { status: 'running' };
  expect(listRepos(repos, NOW)[0]?.runs[0]?.stalled).toBe('spec#1');
});

test('a running copy is live, listed first, and its duration is the time since it started', () => {
  runningCopy(m, 20);
  const started = Date.parse('2026-09-25T09:00:00.000Z');
  const [alpha] = listRepos(index(m.registryDir), started + 5000);
  expect([alpha?.live, alpha?.runs.map((run) => [run.runId, run.status, run.durationMs])]).toEqual([
    true,
    [
      [RUNNING_ID, 'running', 5000],
      [GOLDEN_RUN_ID, 'completed', 16_600],
      [FAKE_2_ID, 'failed', 4900],
    ],
  ]);
});

test("queuePanels gives beta's queue with its counts and its items by state, and nothing once beta's queue/ is gone", () => {
  const [panel, ...others] = queuePanels(index(m.registryDir));
  expect(others).toEqual([]);
  expect([panel?.repo, panel?.workflow, panel?.problem, panel?.queue?.polling.label]).toEqual([
    'beta',
    QUEUE_WORKFLOW,
    undefined,
    'sail',
  ]);
  expect(panel?.counts).toEqual({ queued: 1, dispatched: 1, failed: 0, parked: 1, done: 1 });
  expect(panel?.repoOffers).toEqual(index(m.registryDir).find((repo) => repo.name === 'beta')?.offers);
  expect(panel?.repoOffers?.workflows[QUEUE_WORKFLOW]?.watch?.enabled).toBe(true);
  expect(panel?.items.map((item) => [item.dedupKey, item.state, item.runListed])).toEqual([
    ['ticket:FAKE-3', 'dispatched', true],
    ['ticket:FAKE-5', 'queued', false],
    ['ticket:FAKE-6', 'parked', false],
    ['ticket:FAKE-4', 'done', false],
  ]);
  rmSync(join(m.beta.clone, '.sail-runs', 'queue'), { recursive: true });
  expect(queuePanels(index(m.registryDir))).toEqual([]);
});

test("a panel carries its queue's offers, each item's offers keyed by its dedup key", () => {
  const beta = index(m.registryDir).find((repo) => repo.name === 'beta');
  const panel = queuePanels(index(m.registryDir))[0];
  expect(panel?.offers).toEqual(beta?.queues[0]?.offers);
  expect(Object.keys(panel?.offers?.items ?? {}).sort()).toEqual(
    (panel?.items ?? []).map((item) => item.dedupKey).sort(),
  );
  const bare = queuePanels([{ ...beta, queues: [{ workflow: 'ticket-to-pr' }] } as typeof beta & object])[0];
  expect(bare?.offers).toBeUndefined();
});

test('pollKind is the kind of the last queue:polled event, and undefined with none', () => {
  const polled = (kind?: 'ticket' | 'pr') => ({ type: 'queue:polled', ...(kind ? { kind } : {}) });
  expect([
    pollKind([polled('pr'), { type: 'queue:error' }, polled('ticket')]),
    pollKind([polled('ticket'), polled('pr')]),
    pollKind([{ type: 'watch:added' }]),
    pollKind([polled()]),
    pollKind([]),
  ]).toEqual(['ticket', 'pr', undefined, undefined, undefined]);
});

test('a repository whose .sail/ is gone shows in the list with its problem and no runs', () => {
  rmSync(m.alpha.sailDir, { recursive: true });
  const repos = listRepos(index(m.registryDir), NOW);
  expect(repos.map((repo) => [repo.name, repo.runs.length, typeof repo.problem])).toEqual([
    ['alpha', 0, 'string'],
    ['beta', 2, 'undefined'],
  ]);
  expect(repos[0]?.problem).toContain('no longer exists');
});

test("listRepos groups each repository's runs by workflow without its version, beside the queues it has, by name", () => {
  const repos = listRepos(index(m.registryDir), NOW);
  const groups = repos.flatMap((repo) =>
    repo.workflows.map((workflow) => [repo.name, workflow.name, workflow.runs.map((run) => run.runId), workflow.queue]),
  );
  expect(groups).toEqual([
    ['alpha', 'ticket-to-pr', [GOLDEN_RUN_ID, FAKE_2_ID], undefined],
    ['beta', 'review', [FAKE_4_ID], undefined],
    [
      'beta',
      QUEUE_WORKFLOW,
      [FAKE_3_ID],
      {
        waiting: 1,
        running: 1,
        parked: 1,
        lastPolledAt: '2026-09-24T11:05:00.000Z',
        offers: index(m.registryDir)
          .find((repo) => repo.name === 'beta')
          ?.queues.find((view) => view.workflow === QUEUE_WORKFLOW)?.offers as QueueOffers,
      },
    ],
  ]);
  const queue = repos.find((repo) => repo.name === 'beta')?.workflows[1]?.queue;
  expect(queue).not.toHaveProperty('failed');
  expect([workflowOf({ workflow: 'review@12' }), workflowOf({}), workflowOf({ workflow: '' })]).toEqual([
    'review',
    'unknown',
    'unknown',
  ]);
});

test('a run whose header or summary source is a pull request carries its number, and a ticket run carries none', () => {
  const pr = (number: number) => ({ kind: 'pr', number, headSha: 'abc1234', via: 'cli', forced: [] });
  const [alpha] = index(m.registryDir);
  if (alpha === undefined) throw new Error('no alpha');
  const run = (runId: string, extra: Record<string, unknown>) =>
    ({ runId, status: { status: 'completed' }, summary: null, ...extra }) as unknown as (typeof alpha.runs)[number];
  const summaryOf = (source: unknown) =>
    ({ ...alpha.runs[0]?.summary, source }) as unknown as NonNullable<(typeof alpha.runs)[number]['summary']>;
  const repo = {
    ...alpha,
    queues: [],
    runs: [
      run('pr-12', { source: pr(12) }),
      run('pr-13', { summary: summaryOf(pr(13)) }),
      run('ticket-1', { source: { kind: 'ticket', ticketKey: 'FAKE-9', via: 'cli', forced: [] } }),
    ],
  };
  const runs = listRepos([repo], NOW)[0]?.runs ?? [];
  const byId = (id: string) => runs.find((each) => each.runId === id);
  expect([byId('pr-12')?.pr, byId('pr-12')?.ticketKey]).toEqual([12, undefined]);
  expect([byId('pr-13')?.pr, byId('pr-13')?.ticketKey]).toEqual([13, undefined]);
  expect([byId('ticket-1')?.pr, byId('ticket-1')?.ticketKey]).toEqual([undefined, 'FAKE-9']);
});

test("a run's title is its summary's ticket's, else the one its intake wrote, else its queue item's, and blank ones are passed over (ADW-550)", () => {
  const pr = (number: number) => ({ kind: 'pr', number, headSha: 'abc1234', via: 'watch', forced: [] });
  const [alpha] = index(m.registryDir);
  if (alpha === undefined) throw new Error('no alpha');
  const golden = alpha.runs[0];
  const run = (runId: string, extra: Record<string, unknown>) =>
    ({ runId, status: { status: 'running' }, summary: null, source: pr(12), ...extra }) as unknown as NonNullable<
      typeof golden
    >;
  const item = (runId: string | undefined, title: string) => ({
    dedupKey: `pr:12@${title}`,
    source: { kind: 'pr', number: 12, headSha: 'abc1234', branch: 'b' },
    title,
    url: 'https://example.test/pull/12',
    state: runId === undefined ? 'queued' : 'dispatched',
    attempts: 1,
    addedAt: '2026-10-01T00:00:00.000Z',
    ...(runId === undefined ? {} : { runId }),
  });
  const queues = [
    {
      workflow: 'review',
      watch: { state: 'watched' },
      queue: {
        items: [
          item(undefined, 'waits'),
          item('pr-young', 'from its queue item'),
          item('pr-read', 'queue'),
          item('summarised', 'queue'),
        ],
      },
    },
  ] as unknown as typeof alpha.queues;
  const repo = {
    ...alpha,
    queues,
    runs: [
      run('pr-young', {}),
      run('pr-read', { title: 'from its pr.json' }),
      run('pr-blank', { title: ' ' }),
      run('pr-none', {}),
      run('summarised', { summary: golden?.summary, source: golden?.source, title: 'intake' }),
    ],
  };
  const titles = Object.fromEntries((listRepos([repo], NOW)[0]?.runs ?? []).map((each) => [each.runId, each.title]));
  expect(titles).toEqual({
    'pr-young': 'from its queue item',
    'pr-read': 'from its pr.json',
    'pr-blank': undefined,
    'pr-none': undefined,
    summarised: golden?.summary?.ticket?.title,
  });
  expect(golden?.summary?.ticket?.title).toBeTruthy();
  const young = listRepos([repo], NOW)[0]?.runs.find((each) => each.runId === 'pr-none');
  expect(young && 'title' in young).toBe(false);
});

/** The list's beta when its index entry carries `watching`, and its queue views' `watch` as `watch` says. */
function betaList(watching?: { pid: number; workflows: string[] }, watch?: QueueWatch) {
  const repos = index(m.registryDir).map((repo) =>
    repo.name === 'beta' && watching !== undefined
      ? {
          ...repo,
          watching,
          queues: repo.queues.map((queue) => ({ ...queue, ...(watch === undefined ? {} : { watch }) })),
        }
      : repo,
  );
  const beta = listRepos(repos, NOW).find((repo) => repo.name === 'beta');
  if (beta === undefined) throw new Error('no beta');
  return beta;
}

const watchesOf = (repo: ReturnType<typeof betaList>) =>
  repo.workflows.map((workflow) => [workflow.name, workflow.watch?.state]);

const WHY = "no watcher is running for 'beta': sail watch ticket-to-pr first";

test('with no live watcher a workflow with a queue reads watcher not running, and one with runs alone has no state', () => {
  const beta = betaList();
  expect(watchesOf(beta)).toEqual([
    ['review', undefined],
    [QUEUE_WORKFLOW, 'watcher not running'],
  ]);
  expect(beta.workflows.find((workflow) => workflow.name === QUEUE_WORKFLOW)?.watch).toEqual({
    state: 'watcher not running',
    why: WHY,
  });
});

test("a queue view's watch is its workflow's and its panel's: watched, or not watched with its reason", () => {
  const live = { pid: 1, workflows: [QUEUE_WORKFLOW] };
  expect(watchesOf(betaList(live, { state: 'watched' }))).toEqual([
    ['review', undefined],
    [QUEUE_WORKFLOW, 'watched'],
  ]);
  const not = { state: 'not watched' as const, why: 'it does not watch' };
  const beta = betaList({ pid: 1, workflows: [] }, not);
  expect(watchesOf(beta)).toEqual([
    ['review', undefined],
    [QUEUE_WORKFLOW, 'not watched'],
  ]);
  expect(beta.workflows.find((workflow) => workflow.name === QUEUE_WORKFLOW)?.watch).toEqual(not);
  const repos = index(m.registryDir).map((repo) => ({
    ...repo,
    queues: repo.queues.map((queue) => ({ ...queue, watch: not })),
  }));
  expect(queuePanels(repos).map((panel) => panel.watch)).toEqual([not]);
});

test("a repository's list entry carries the offers its index entry has, and a workflow's watch button comes from them alone", () => {
  const entry = index(m.registryDir).find((repo) => repo.name === 'beta');
  const beta = betaList();
  expect(beta.offers).toEqual(entry?.offers);
  expect(beta.offers?.workflows).toEqual({ [QUEUE_WORKFLOW]: { watch: { enabled: true } } });
  expect(beta.workflows.map((workflow) => workflow.name)).toEqual(['review', QUEUE_WORKFLOW]);
  expect(Object.keys(beta.workflows[0] ?? {}).sort()).toEqual(['name', 'runs']);
  const { offers: _, ...without } = entry as NonNullable<typeof entry>;
  expect(listRepos([without], NOW)[0]?.offers).toBeUndefined();
});

test('a workflow in the watch set with no queue view is listed too, with no runs, and reads watched', () => {
  const beta = betaList({ pid: 1, workflows: ['review', 'ghost', QUEUE_WORKFLOW] }, { state: 'watched' });
  expect(watchesOf(beta)).toEqual([
    ['ghost', 'watched'],
    ['review', 'watched'],
    [QUEUE_WORKFLOW, 'watched'],
  ]);
  expect(beta.workflows.find((workflow) => workflow.name === 'ghost')?.runs).toEqual([]);
  expect(beta.workflows.find((workflow) => workflow.name === 'ghost')?.queue).toEqual({ waiting: 0 });
});

test("a queue's pause and hold, and its failed items, are carried on its workflow's queue", () => {
  const file = join(m.beta.clone, '.sail-runs', 'queue', QUEUE_WORKFLOW, 'queue.json');
  const queue = JSON.parse(readFileSync(file, 'utf8'));
  queue.polling.paused = {
    port: 'ticketSource',
    adapter: 'fake',
    message: 'unreachable',
    at: '2026-09-24T11:05:00.000Z',
  };
  queue.held = {
    until: '2026-09-24T12:00:00.000Z',
    runId: FAKE_3_ID,
    reason: 'usage limit',
    at: '2026-09-24T11:05:00.000Z',
  };
  queue.items.push({ ...queue.items[0], dedupKey: 'ticket:ADW-9', state: 'failed' });
  writeFileSync(file, JSON.stringify(queue));
  const got = betaList().workflows.find((workflow) => workflow.name === QUEUE_WORKFLOW)?.queue;
  expect(got?.paused).toEqual({ port: 'ticketSource', adapter: 'fake', message: 'unreachable' });
  expect(got?.held).toEqual({ until: '2026-09-24T12:00:00.000Z', reason: 'usage limit' });
  expect(got?.failed).toBe(1);
});

test("a queue whose queue.json can't be read has a problem and no waiting count in the list, and one not written yet has waiting 0", () => {
  const queues = join(m.beta.clone, '.sail-runs', 'queue');
  mkdirSync(join(queues, 'broken'));
  writeFileSync(join(queues, 'broken', 'queue.json'), '{');
  mkdirSync(join(queues, 'fresh'));
  const queueOf = (name: string) => betaList().workflows.find((workflow) => workflow.name === name)?.queue;
  const broken = queueOf('broken');
  expect(broken?.problem?.startsWith("queue.json can't be read")).toBe(true);
  expect(broken).not.toHaveProperty('waiting');
  expect(broken?.offers).toBeDefined();
  expect(queueOf('fresh')).toEqual({ waiting: 0, offers: expect.any(Object) });
});

test('a tick run, from its header or its summary, carries its due time and no ticket key or pull request, and a poll of kind tick is a tick queue', () => {
  const tick = { kind: 'tick', workflow: 'sweep', dueAt: '2026-10-01T08:30:00.000Z', via: 'watch', forced: [] };
  const [alpha] = index(m.registryDir);
  if (alpha === undefined) throw new Error('no alpha');
  const run = (runId: string, extra: Record<string, unknown>) =>
    ({ runId, status: { status: 'completed' }, summary: null, ...extra }) as unknown as (typeof alpha.runs)[number];
  const summary = { ...alpha.runs[0]?.summary, source: tick } as unknown as NonNullable<
    (typeof alpha.runs)[number]['summary']
  >;
  const repo = { ...alpha, queues: [], runs: [run('tick-1', { source: tick }), run('tick-2', { summary })] };
  const runs = listRepos([repo], NOW)[0]?.runs ?? [];
  expect(runs.map((each) => [each.runId, each.dueAt, each.ticketKey, each.pr]).sort()).toEqual([
    ['tick-1', tick.dueAt, undefined, undefined],
    ['tick-2', tick.dueAt, undefined, undefined],
  ]);
  expect(pollKind([{ type: 'queue:polled', kind: 'tick' } as never])).toBe('tick');
});

test('listRun carries ofTicket, merged and the summary message, and a pull-request run still has no ticketKey (ADW-623)', () => {
  const [repo] = index(m.registryDir);
  const run = repo?.runs[0];
  if (repo === undefined || run === undefined) throw new Error('no run');
  const pr = {
    ...run,
    runId: 'pr-1',
    source: { kind: 'pr' as const, number: 12, headSha: 'a'.repeat(40), via: 'cli' as const, forced: [] },
  };
  const message = 'handed back: tests failed';
  const { ticket: _t, ...summary } = run.summary ?? ({} as NonNullable<typeof run.summary>);
  const item = {
    ...pr,
    ofTicket: 'FAKE-9',
    merged: true as const,
    summary: { ...summary, message, source: pr.source },
  };
  const listed = listRepos([{ ...repo, runs: [item] }], NOW)[0]?.runs[0];
  expect([listed?.ofTicket, listed?.merged, listed?.message, listed?.ticketKey, listed?.pr]).toEqual([
    'FAKE-9',
    true,
    message,
    undefined,
    12,
  ]);
});

test("listRun carries a run's hand-over from its summary, and a run whose summary has none lists none", () => {
  const [repo] = index(m.registryDir);
  const run = repo?.runs[0];
  if (repo === undefined || run === undefined || run.summary === null) throw new Error('no run');
  const handOver = { reason: 'gate files', nextStep: 'merge it' };
  const handed = { ...run, summary: { ...run.summary, handOver } };
  const plain = { ...run, summary: { ...run.summary } };
  Reflect.deleteProperty(plain.summary, 'handOver');
  const [listedHanded, listedPlain] = listRepos([{ ...repo, runs: [handed, plain] }], NOW)[0]?.runs ?? [];
  expect(listedHanded?.handOver).toEqual(handOver);
  expect(listedPlain).not.toHaveProperty('handOver');
});

test('todayCost sums and counts only the runs started today across every repository, at the given offset', () => {
  const repos = [
    {
      runs: [
        { startedAt: '2026-10-01T09:00:00.000Z', costUsd: 1.5 },
        { startedAt: '2026-09-30T23:30:00.000Z', costUsd: 10 },
        { startedAt: '2026-10-01T11:00:00.000Z' },
      ],
    },
    { runs: [{ startedAt: '2026-10-01T00:00:00.000Z', costUsd: 2.25 }, { costUsd: 7 }] },
  ];
  expect(todayCost(repos, { now: NOW, tz: 0 })).toEqual({ usd: 3.75, runs: 3 });
  // At 120 minutes east of UTC, 23:30Z of the 30th is already the 1st, and the day is the 1st still.
  expect(todayCost(repos, { now: NOW, tz: 120 })).toEqual({ usd: 13.75, runs: 4 });
  expect(todayCost([], { now: NOW, tz: 0 })).toEqual({ usd: 0, runs: 0 });
});
