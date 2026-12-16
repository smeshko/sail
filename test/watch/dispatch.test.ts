// One workflow's dispatch (DECISIONS D6-D9): settle the items whose run has ended, then start due items within the
// cap, skipping a leased branch without a slot or an attempt, and dropping an item no longer eligible. On the stub's
// file-backed fakes in a temp repository, a hand-moved clock and a fake spawner.
import { afterAll, expect, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createFakeTicketSource } from '../../src/adapters/fake/ticket-source';
import { branchFor } from '../../src/engine/branch';
import { handOffFile, holdRun, releaseHold as releaseRunHold, requestStop } from '../../src/engine/control';
import { writeStatus } from '../../src/engine/run-dir';
import { claimComment } from '../../src/engine/source';
import { readEvents } from '../../src/events/consumers/ndjson';
import type { CodeHost } from '../../src/ports/code-host';
import { PortError } from '../../src/ports/errors';
import type { TicketSource } from '../../src/ports/ticket-source';
import type { PullRequestDetails } from '../../src/ports/types';
import type { WorkspacePort } from '../../src/ports/workspace';
import { createDispatcher, type Settled } from '../../src/watch/dispatch';
import { type HoldTarget, readHold, releaseHold, writeHold } from '../../src/watch/holds';
import { itemLine } from '../../src/watch/queue-commands';
import { openQueue, type QueueStore, queueDir } from '../../src/watch/queue-store';
import { dispatchLog, spawnResume, spawnRun } from '../../src/watch/spawn';
import { fakeAdapters } from '../helpers/adapters';
import { copyFixture, patchTicket } from '../helpers/fixture';
import { writeLiveRun } from '../helpers/live-run';
import { commitBranch, seedPullRequests } from '../helpers/pr-workflow';
import { manualClock, queueEventIssues, queueEvents, sourceKey, ticket } from '../helpers/queue';
import { sharedSource } from '../helpers/seeded';
import { writeStub } from '../helpers/stub-workflow';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';
import { FAKE_PID, type FakeSpawner, fakeSpawner, writeTickets } from '../helpers/watched';

const START = '2026-10-15T09:00:00.000Z';
const FIVE_MINUTES = 5 * 60_000;
const BACKOFF = 15 * 60_000;
const PORT_BACKOFF = [1, 2, 5, 10, 30].map((minutes) => minutes * 60_000);

/** FAKE-1 to FAKE-n, designated and Todo. */
const designated = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ key: `FAKE-${index + 1}`, labels: ['sail'] }));

interface World {
  runs: string;
  clock: ReturnType<typeof manualClock>;
  store: QueueStore;
  ticketSource: TicketSource;
  adapters: Awaited<ReturnType<typeof fakeAdapters>>;
  spawner: FakeSpawner;
  settled: Settled[];
  errors: string[];
  dispatcher: (store?: QueueStore) => ReturnType<typeof createDispatcher>;
}

/**
 * The stub with `count` designated tickets, all queued in workflow `a`'s queue, and a dispatcher of `a` at `cap`.
 * `claiming` runs claim their ticket as they start; `source` stands in for the ticket source the dispatch re-checks with.
 */
async function world(
  repo: TempRepo,
  count: number,
  cap: number,
  options: {
    claiming?: boolean;
    source?: (own: TicketSource) => TicketSource;
    workspace?: (own: WorkspacePort) => WorkspacePort;
    paused?: () => boolean;
    sail?: () => string;
    pullBlocked?: () => string | undefined;
    onHeld?: () => void;
    ignorePrerequisites?: boolean;
    machine?: { dir: string; keys: string[]; repository: string; aliasKeys?: AliasKeys };
  } = {},
): Promise<World> {
  writeTickets(writeStub(repo.dir), designated(count));
  const adapters = await fakeAdapters(repo.dir);
  const runs = join(repo.dir, '.sail-runs');
  const clock = manualClock(START);
  const opened = () => {
    const store = openQueue({ runsDir: runs, workflow: 'a', label: 'sail', now: clock });
    if ('refused' in store) throw new Error(store.refused);
    return store;
  };
  const store = opened();
  const own = adapters.ports.ticketSource;
  store.add(await own.listDesignated('sail'));
  const ticketSource = options.source?.(own) ?? own;
  const spawner = fakeSpawner(runs, options.claiming === false ? undefined : own);
  const settled: Settled[] = [];
  const errors: string[] = [];
  const workspace = options.workspace?.(adapters.ports.workspace) ?? adapters.ports.workspace;
  const dispatcher = (on: QueueStore = store) =>
    createDispatcher({
      workflow: 'a',
      label: 'sail',
      maxConcurrentRuns: cap,
      branchPrefix: 'sail/',
      runsDir: runs,
      root: repo.dir,
      store: on,
      ticketSource,
      codeHost: adapters.ports.codeHost,
      workspace,
      env: repo.env,
      now: clock,
      usageLimitBackoffMs: BACKOFF,
      portUnavailableBackoffMs: PORT_BACKOFF,
      spawn: spawner.spawn,
      resume: spawner.resume,
      isAlive: spawner.isAlive,
      onSettled: (each) => settled.push(each),
      onError: (message) => errors.push(message),
      ...(options.paused === undefined ? {} : { paused: options.paused }),
      ...(options.sail === undefined ? {} : { sail: options.sail }),
      ...(options.pullBlocked === undefined ? {} : { pullBlocked: options.pullBlocked }),
      ...(options.onHeld === undefined ? {} : { onHeld: options.onHeld }),
      ...(options.ignorePrerequisites === undefined ? {} : { ignorePrerequisites: options.ignorePrerequisites }),
      ...(options.machine === undefined
        ? {}
        : {
            machineDir: options.machine.dir,
            harnessKeys: () => options.machine?.keys ?? [],
            ...(options.machine.aliasKeys === undefined
              ? {}
              : { aliasKeys: () => targetsOf(options.machine?.aliasKeys ?? []) }),
            repository: options.machine.repository,
          }),
    });
  return { runs, clock, store, ticketSource, adapters, spawner, settled, errors, dispatcher };
}

/** An alias's targets: a bare string is a harness key with no model, and a target names its model. */
type AliasKeys = (string | HoldTarget)[][];
const targetsOf = (aliases: AliasKeys): HoldTarget[][] =>
  aliases.map((alias) => alias.map((each) => (typeof each === 'string' ? { key: each, model: '' } : each)));

const spawnedKeys = (spawner: FakeSpawner) => spawner.runs.map((run) => run.ticketKey);
const states = (store: QueueStore) =>
  store.snapshot().items.map((item) => `${sourceKey(item)} ${item.state} ${item.attempts}`);
const eventsOf = (runs: string, type: string) =>
  queueEvents(queueDir(runs, 'a'))
    .filter((event) => event.type === type)
    .map(({ seq, ts, workflow, type: _, ...rest }) => rest);

/** Leases `ticketKey`'s branch to a run started by hand: this process, with a run directory that has no STATUS yet. */
async function leaseByHand(w: World, ticketKey: string) {
  const { workspace } = w.adapters.ports;
  const { url } = await workspace.repository();
  const branch = branchFor('sail/', ticketKey, `Ticket ${ticketKey}`);
  const holder = {
    runId: `${ticketKey}-01M3BWNZM08Q4T6V2XRJ5KWD3N`,
    runDir: join(w.runs, 'by-hand'),
    pid: process.pid,
  };
  const leased = await workspace.lease(url, branch, holder);
  expect(leased.leased).toBe(true);
  return { branch, holder, release: () => workspace.releaseLease(url, branch, holder.runId) };
}

test('configure changes the cap a tick dispatches to, starting nothing over a lowered one', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 5, 3);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-3']);

    dispatcher.configure({ label: 'sail', maxConcurrentRuns: 1, waitingRecheckMs: 60_000, ignorePrerequisites: false });
    await w.spawner.end('FAKE-1');
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-3']);
    expect(dispatcher.inFlight()).toBe(2);
    await w.spawner.end('FAKE-2');
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-3']);

    dispatcher.configure({ label: 'sail', maxConcurrentRuns: 3, waitingRecheckMs: 60_000, ignorePrerequisites: false });
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-3', 'FAKE-4', 'FAKE-5']);
  });
});

test('a cap of 2 starts the first two due items in queue order, and once one completes the next tick settles it done and starts the third', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 4, 2);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect([spawnedKeys(w.spawner), dispatcher.inFlight()]).toEqual([['FAKE-1', 'FAKE-2'], 2]);
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    expect(w.store.snapshot().items[0]).toMatchObject({
      state: 'dispatched',
      attempts: 1,
      runId: w.spawner.run('FAKE-1').runId,
      pid: w.spawner.run('FAKE-1').pid,
    });
    await w.spawner.end('FAKE-1');
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-3']);
    expect(states(w.store)).toEqual(['FAKE-1 done 1', 'FAKE-2 dispatched 1', 'FAKE-3 dispatched 1', 'FAKE-4 queued 0']);
    const run1 = w.spawner.run('FAKE-1').runId;
    expect(w.settled).toEqual([{ dedupKey: 'ticket:FAKE-1', ticketKey: 'FAKE-1', runId: run1, outcome: 'done' }]);
    expect(eventsOf(w.runs, 'queue:dispatched').map((event) => event.dedupKey)).toEqual([
      'ticket:FAKE-1',
      'ticket:FAKE-2',
      'ticket:FAKE-3',
    ]);
    expect(queueEventIssues(queueDir(w.runs, 'a'))).toEqual([]);
  });
});

test('a due item whose branch a live run leases waits with its attempts, says so once across ticks, gives its slot to the next, and starts once released', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 2, 2);
    const byHand = await leaseByHand(w, 'FAKE-1');
    const dispatcher = w.dispatcher();
    for (let tick = 0; tick < 3; tick += 1) await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-2']);
    expect(states(w.store)).toEqual(['FAKE-1 queued 0', 'FAKE-2 dispatched 1']);
    expect(eventsOf(w.runs, 'queue:skipped_leased')).toEqual([
      { dedupKey: 'ticket:FAKE-1', branch: byHand.branch, heldBy: byHand.holder.runId },
    ]);
    await byHand.release();
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-2', 'FAKE-1']);
    expect(states(w.store)).toEqual(['FAKE-1 dispatched 1', 'FAKE-2 dispatched 1']);
    expect(queueEventIssues(queueDir(w.runs, 'a'))).toEqual([]);
  });
});

test('a ticket that became In Progress, or lost its label, since it was queued is dropped with its reason and never spawned', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 3, 3);
    const state = join(repo.dir, '.sail-runs', 'fake', 'tickets.json');
    const seed = JSON.parse(readFileSync(join(repo.dir, '.sail', 'fake', 'tickets.json'), 'utf8'));
    seed.tickets[1].labels = [];
    mkdirSync(join(repo.dir, '.sail-runs', 'fake'), { recursive: true });
    writeFileSync(state, JSON.stringify(seed));
    expect((await w.ticketSource.claim('FAKE-1')).claimed).toBe(true);
    await w.dispatcher().tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-3']);
    expect(states(w.store)).toEqual(['FAKE-3 dispatched 1']);
    expect(eventsOf(w.runs, 'queue:dropped')).toEqual([
      { dedupKey: 'ticket:FAKE-1', reason: 'it is In Progress' },
      { dedupKey: 'ticket:FAKE-2', reason: "it is not designated: it carries no 'sail' label" },
    ]);
    expect(queueEventIssues(queueDir(w.runs, 'a'))).toEqual([]);
  });
});

test('a ticket the re-check no longer finds is dropped as no longer existing, never spawned or retried, and the next due item starts in the same tick', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 2, 2, {
      source: (own) => ({
        ...own,
        get: (ticketKey: string) => {
          if (ticketKey === 'FAKE-1') throw new PortError('ticketSource', 'get', 'not_found', 'no ticket FAKE-1');
          return own.get(ticketKey);
        },
      }),
    });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-2']);
    expect(states(w.store)).toEqual(['FAKE-2 dispatched 1']);
    expect(eventsOf(w.runs, 'queue:dropped')).toEqual([
      { dedupKey: 'ticket:FAKE-1', reason: 'it no longer exists: ticketSource.get: no ticket FAKE-1' },
    ]);
    expect(w.settled).toEqual([]);
    w.clock.advance(FIVE_MINUTES);
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-2']);
    expect(queueEventIssues(queueDir(w.runs, 'a'))).toEqual([]);
  });
});

test('a re-check the ticket source fails leaves the item failed with no attempt, due again after the first retry delay, and the rest for the next tick', async () => {
  await withTempRepo(async (repo) => {
    let down = true;
    const w = await world(repo, 2, 2, {
      source: (own) => ({
        ...own,
        get: (ticketKey: string) => {
          if (down) throw new PortError('ticketSource', 'get', 'unavailable', 'bad gateway');
          return own.get(ticketKey);
        },
      }),
    });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual([]);
    expect(states(w.store)).toEqual(['FAKE-1 failed 0', 'FAKE-2 queued 0']);
    expect(w.store.snapshot().items[0]).toMatchObject({
      reason: 'ticketSource.get: bad gateway (unavailable)',
      retryAt: new Date(Date.parse(START) + FIVE_MINUTES).toISOString(),
    });
    down = false;
    w.clock.advance(FIVE_MINUTES - 1);
    expect(w.store.due().map(sourceKey)).toEqual(['FAKE-2']);
    w.clock.advance(1);
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
  });
});

test('a waiting item whose ticket read fails once is queued and waiting again on the next good read, with its reason and retryAt cleared and queue:waiting recorded', async () => {
  await withTempRepo(async (repo) => {
    let down = false;
    const w = await world(repo, 1, 1, {
      claiming: false,
      source: (own) => ({
        ...own,
        get: (ticketKey: string) => {
          if (down) throw new PortError('ticketSource', 'get', 'unavailable', 'bad gateway');
          return own.get(ticketKey);
        },
      }),
    });
    patchTicket(join(repo.dir, '.sail'), 'FAKE-1', { prerequisites: ['FAKE-99'] });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect(states(w.store)).toEqual(['FAKE-1 queued 0']);
    expect(w.store.snapshot().items[0]?.waitingOn).toEqual(['FAKE-99 (unreadable)']);
    expect(eventsOf(w.runs, 'queue:waiting')).toHaveLength(1);
    down = true;
    w.clock.advance(FIVE_MINUTES);
    await dispatcher.tick();
    expect(states(w.store)).toEqual(['FAKE-1 failed 0']);
    expect(w.store.snapshot().items[0]).toMatchObject({
      reason: 'ticketSource.get: bad gateway (unavailable)',
      waitingOn: ['FAKE-99 (unreadable)'],
    });
    expect(w.store.snapshot().items[0]?.retryAt).toBeDefined();
    down = false;
    w.clock.advance(FIVE_MINUTES);
    await dispatcher.tick();
    const item = w.store.snapshot().items[0];
    expect(states(w.store)).toEqual(['FAKE-1 queued 0']);
    expect(item?.waitingOn).toEqual(['FAKE-99 (unreadable)']);
    expect(item?.reason).toBeUndefined();
    expect(item?.retryAt).toBeUndefined();
    expect(eventsOf(w.runs, 'queue:waiting')).toHaveLength(2);
    expect(spawnedKeys(w.spawner)).toEqual([]);
    const line = itemLine(item as NonNullable<typeof item>);
    expect(line.startsWith('queued ')).toBe(true);
    expect(line).toContain('waiting on FAKE-99 (unreadable)');
    expect(line).not.toContain('retry at');
    w.clock.advance(FIVE_MINUTES);
    await dispatcher.tick();
    expect(eventsOf(w.runs, 'queue:waiting')).toHaveLength(2);
  });
});

test("a run that failed fails its item with the stop reason and parks it on the second, and a start refused before its run directory fails it with its log's last line", async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 2, 2, { claiming: false });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    const first = w.spawner.run('FAKE-1').runId;
    await w.spawner.end('FAKE-1', { status: 'failed', stopReason: 'stage_error' });
    await w.spawner.end('FAKE-2', { refused: 'sail FAKE-2: the branch sail/FAKE-2-ticket-fake-2 is leased by run X' });
    await dispatcher.tick();
    const refused = 'its start was refused: sail FAKE-2: the branch sail/FAKE-2-ticket-fake-2 is leased by run X';
    expect(w.store.snapshot().items.map(({ state, attempts, reason }) => ({ state, attempts, reason }))).toEqual([
      { state: 'failed', attempts: 1, reason: `run ${first} failed (stage_error)` },
      { state: 'failed', attempts: 1, reason: refused },
    ]);
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);

    w.clock.advance(FIVE_MINUTES);
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-1', 'FAKE-2']);
    const second = w.spawner.run('FAKE-1').runId;
    await w.spawner.end('FAKE-1', { status: 'failed', stopReason: 'workflow_failed' });
    await dispatcher.tick();
    expect(states(w.store)).toEqual(['FAKE-1 parked 2', 'FAKE-2 dispatched 2']);
    expect(eventsOf(w.runs, 'queue:parked')).toEqual([
      { dedupKey: 'ticket:FAKE-1', attempts: 2, reason: `run ${second} failed (workflow_failed)` },
    ]);
    expect(w.settled.map(({ ticketKey, outcome }) => `${ticketKey} ${outcome}`)).toEqual([
      'FAKE-1 retry',
      'FAKE-2 retry',
      'FAKE-1 parked',
    ]);
    expect(queueEventIssues(queueDir(w.runs, 'a'))).toEqual([]);
  });
});

test('a paused dispatch starts and resumes nothing but still settles what ended, and once unpaused it starts and resumes as before', async () => {
  await withTempRepo(async (repo) => {
    let paused = false;
    const w = await world(repo, 3, 2, { paused: () => paused });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    paused = true;
    await w.spawner.end('FAKE-1');
    await w.spawner.end('FAKE-2', { status: 'suspended', stopReason: 'interrupted' });
    await dispatcher.tick();
    const whilePaused = { spawned: spawnedKeys(w.spawner), resumes: w.spawner.resumes.length, states: states(w.store) };
    paused = false;
    await dispatcher.tick();
    expect({
      whilePaused,
      after: { spawned: spawnedKeys(w.spawner), resumes: w.spawner.resumes.length, states: states(w.store) },
    }).toEqual({
      whilePaused: {
        spawned: ['FAKE-1', 'FAKE-2'],
        resumes: 0,
        states: ['FAKE-1 done 1', 'FAKE-2 dispatched 1', 'FAKE-3 queued 0'],
      },
      after: {
        spawned: ['FAKE-1', 'FAKE-2', 'FAKE-3'],
        resumes: 1,
        states: ['FAKE-1 done 1', 'FAKE-2 dispatched 1', 'FAKE-3 dispatched 1'],
      },
    });
  });
});

test('a run whose process is gone while it reads suspended interrupted or running is resumed once, with run:resumed saying where it was, and its resume holds the slot', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 3, 2);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'interrupted' });
    await w.spawner.end('FAKE-2', { status: 'running' });
    await dispatcher.tick();
    await dispatcher.tick();
    const run1 = w.spawner.run('FAKE-1').runId;
    const run2 = w.spawner.run('FAKE-2').runId;
    expect({
      spawned: spawnedKeys(w.spawner),
      resumes: w.spawner.resumes.map(({ runId, pid }) => [runId, pid]),
      items: w.store.snapshot().items.map((item) => [sourceKey(item), item.state, item.attempts, item.pid]),
      inFlight: dispatcher.inFlight(),
      resumed: eventsOf(w.runs, 'run:resumed'),
      settled: w.settled,
      issues: queueEventIssues(queueDir(w.runs, 'a')),
    }).toEqual({
      spawned: ['FAKE-1', 'FAKE-2'],
      resumes: [
        [run1, FAKE_PID + 2],
        [run2, FAKE_PID + 3],
      ],
      items: [
        ['FAKE-1', 'dispatched', 1, FAKE_PID + 2],
        ['FAKE-2', 'dispatched', 1, FAKE_PID + 3],
        ['FAKE-3', 'queued', 0, undefined],
      ],
      inFlight: 2,
      resumed: [
        {
          dedupKey: 'ticket:FAKE-1',
          run: run1,
          pid: FAKE_PID + 2,
          from: { status: 'suspended', stopReason: 'interrupted' },
        },
        { dedupKey: 'ticket:FAKE-2', run: run2, pid: FAKE_PID + 3, from: { status: 'running' } },
      ],
      settled: [],
      issues: [],
    });
  });
});

test('a run suspended on the usage limit holds the workflow: nothing starts and an interrupted run is not resumed, no attempt is counted and nothing is parked; past the hold, queue:released, the runs are resumed and the queued item starts', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 4, 3);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'usage_limit' });
    await w.spawner.end('FAKE-2', { status: 'suspended', stopReason: 'interrupted' });
    await w.spawner.end('FAKE-3');
    await dispatcher.tick();
    await dispatcher.tick();
    const held = {
      spawned: spawnedKeys(w.spawner),
      resumes: w.spawner.resumes.length,
      items: w.store.snapshot().items.map((item) => [sourceKey(item), item.state, item.attempts]),
      held: eventsOf(w.runs, 'queue:held').map(({ dedupKey, until, run, reason }) => ({
        dedupKey,
        until,
        run,
        reason,
      })),
      settled: w.settled,
    };
    w.clock.advance(16 * 60_000);
    await dispatcher.tick();
    const run1 = w.spawner.run('FAKE-1').runId;
    expect({
      held,
      after: {
        spawned: spawnedKeys(w.spawner),
        resumes: w.spawner.resumes.map(({ runId }) => runId),
        released: eventsOf(w.runs, 'queue:released').length,
        resumed: eventsOf(w.runs, 'run:resumed').map(({ dedupKey, from }) => [dedupKey, from]),
        stillHeld: w.store.snapshot().held,
        items: w.store.snapshot().items.map((item) => [sourceKey(item), item.state, item.attempts]),
      },
      issues: queueEventIssues(queueDir(w.runs, 'a')),
    }).toEqual({
      held: {
        spawned: ['FAKE-1', 'FAKE-2', 'FAKE-3'],
        resumes: 0,
        items: [
          ['FAKE-1', 'dispatched', 1],
          ['FAKE-2', 'dispatched', 1],
          ['FAKE-3', 'done', 1],
          ['FAKE-4', 'queued', 0],
        ],
        held: [
          { dedupKey: undefined, until: '2026-10-15T09:15:00.000Z', run: run1, reason: 'a run hit the usage limit' },
        ],
        settled: [
          { dedupKey: 'ticket:FAKE-3', ticketKey: 'FAKE-3', runId: w.spawner.run('FAKE-3').runId, outcome: 'done' },
        ],
      },
      after: {
        spawned: ['FAKE-1', 'FAKE-2', 'FAKE-3', 'FAKE-4'],
        resumes: [run1, w.spawner.run('FAKE-2').runId],
        released: 1,
        resumed: [
          ['ticket:FAKE-1', { status: 'suspended', stopReason: 'usage_limit' }],
          ['ticket:FAKE-2', { status: 'suspended', stopReason: 'interrupted' }],
        ],
        stillHeld: undefined,
        items: [
          ['FAKE-1', 'dispatched', 1],
          ['FAKE-2', 'dispatched', 1],
          ['FAKE-3', 'done', 1],
          ['FAKE-4', 'dispatched', 1],
        ],
      },
      issues: [],
    });
  });
});

test('a run that crashed is resumed once, and a resume that crashes again parks its item with the error:crash message', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'crashed' });
    await dispatcher.tick();
    const runId = w.spawner.run('FAKE-1').runId;
    expect(w.spawner.resumes.map((resume) => resume.runId)).toEqual([runId]);
    expect(eventsOf(w.runs, 'run:resumed').map(({ from }) => from)).toEqual([
      { status: 'suspended', stopReason: 'crashed' },
    ]);

    w.clock.advance(60_000);
    const crash = {
      seq: 1,
      ts: w.clock().toISOString(),
      runId,
      type: 'error:crash',
      key: 'spec#1',
      message: 'journal broke',
    };
    writeFileSync(join(w.runs, runId, 'events.ndjson'), `${JSON.stringify(crash)}\n`);
    w.spawner.endResume(runId, { status: 'suspended', stopReason: 'crashed', log: '    at drive (runtime.ts:817:31)' });
    await dispatcher.tick();
    expect(w.spawner.resumes).toHaveLength(1);
    expect(w.store.snapshot().items.map((item) => [item.state, item.reason])).toEqual([
      ['parked', 'its resume failed: journal broke'],
    ]);
  });
});

test("a run whose resume from an interruption crashed is parked with the error:crash message, not the log's stack frame", async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'interrupted' });
    await dispatcher.tick();
    const runId = w.spawner.run('FAKE-1').runId;
    expect(w.spawner.resumes.map((resume) => resume.runId)).toEqual([runId]);

    w.clock.advance(60_000);
    const crash = {
      seq: 1,
      ts: w.clock().toISOString(),
      runId,
      type: 'error:crash',
      key: 'spec#1',
      message: 'journal broke',
    };
    writeFileSync(join(w.runs, runId, 'events.ndjson'), `${JSON.stringify(crash)}\n`);
    w.spawner.endResume(runId, { status: 'suspended', stopReason: 'crashed', log: '    at drive (runtime.ts:817:31)' });
    await dispatcher.tick();
    expect(w.spawner.resumes).toHaveLength(1);
    expect(w.store.snapshot().items.map((item) => [item.state, item.reason])).toEqual([
      ['parked', 'its resume failed: journal broke'],
    ]);
  });
});

test('a resumed run that hits the usage limit again is held again and resumed again past it; one whose resume left it on the same limit is parked; and once held again, it is not a run this dispatcher resumed', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 2, 2);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'usage_limit' });
    await w.spawner.end('FAKE-2', { status: 'suspended', stopReason: 'usage_limit' });
    await dispatcher.tick();
    w.clock.advance(16 * 60_000);
    await dispatcher.tick();
    const [run1, run2] = [w.spawner.run('FAKE-1').runId, w.spawner.run('FAKE-2').runId];
    // FAKE-1's resume hits the limit again, at 09:20; FAKE-2's is refused, leaving its run as it was.
    w.clock.advance(4 * 60_000);
    const limit = {
      seq: 1,
      ts: w.clock().toISOString(),
      runId: run1,
      type: 'run:suspended',
      stopReason: 'usage_limit',
      key: 'spec#1',
      resetsAt: '2026-10-15T10:00:00.000Z',
    };
    writeFileSync(join(w.runs, run1, 'events.ndjson'), `${JSON.stringify(limit)}\n`);
    w.spawner.endResume(run1, { status: 'suspended', stopReason: 'usage_limit' });
    w.spawner.endResume(run2, { log: 'sail resume: LINEAR_API_KEY is not set', code: 3 });
    await dispatcher.tick();
    const held = eventsOf(w.runs, 'queue:held').map(({ until }) => until);
    const parked = w.store.snapshot().items.map((item) => [sourceKey(item), item.state, item.reason]);
    // A resume started by hand while the dispatch was held ends interrupted: past the hold, it is resumed, not parked.
    writeStatus(join(w.runs, run1), 'suspended', 'interrupted');
    w.clock.advance(41 * 60_000);
    await dispatcher.tick();
    expect({
      held,
      parked,
      resumes: w.spawner.resumes.map(({ runId }) => runId),
      resumed: eventsOf(w.runs, 'run:resumed').map(({ dedupKey, from }) => [dedupKey, from]),
    }).toEqual({
      held: ['2026-10-15T09:15:00.000Z', '2026-10-15T10:00:00.000Z'],
      parked: [
        ['FAKE-1', 'dispatched', undefined],
        ['FAKE-2', 'parked', 'its resume failed: sail resume: LINEAR_API_KEY is not set'],
      ],
      resumes: [run1, run2, run1],
      resumed: [
        ['ticket:FAKE-1', { status: 'suspended', stopReason: 'usage_limit' }],
        ['ticket:FAKE-2', { status: 'suspended', stopReason: 'usage_limit' }],
        ['ticket:FAKE-1', { status: 'suspended', stopReason: 'interrupted' }],
      ],
    });
  });
});

test('a resumed run that hits the usage limit again with no event to date it by is held for the back-off from when it was seen again, not from the first limit', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'usage_limit' });
    await dispatcher.tick();
    const run1 = w.spawner.run('FAKE-1').runId;
    // A resume started by hand while the dispatch was held ends interrupted: past the hold, the dispatcher resumes it.
    writeStatus(join(w.runs, run1), 'suspended', 'interrupted');
    w.clock.advance(16 * 60_000);
    await dispatcher.tick();
    // That resume hits the limit again at 09:20, leaving no event.
    w.clock.advance(4 * 60_000);
    w.spawner.endResume(run1, { status: 'suspended', stopReason: 'usage_limit' });
    await dispatcher.tick();
    expect({
      held: eventsOf(w.runs, 'queue:held').map(({ until }) => until),
      resumes: w.spawner.resumes.map(({ runId }) => runId),
    }).toEqual({
      held: ['2026-10-15T09:15:00.000Z', '2026-10-15T09:35:00.000Z'],
      resumes: [run1],
    });
  });
});

test('a dispatcher started again over the same queue, with the runs still alive, spawns nothing for them and counts them against the cap', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 3, 2);
    await w.dispatcher().tick();
    const reopened = openQueue({ runsDir: w.runs, workflow: 'a', label: 'sail', now: w.clock });
    if ('refused' in reopened) throw new Error(reopened.refused);
    const again = w.dispatcher(reopened);
    for (let tick = 0; tick < 3; tick += 1) await again.tick();
    expect([spawnedKeys(w.spawner), again.inFlight()]).toEqual([['FAKE-1', 'FAKE-2'], 2]);
    await w.spawner.end('FAKE-1');
    await again.tick();
    await again.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-3']);
  });
});

test('an item whose title changed since it was queued waits on a lease of the branch its fresh title names', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1);
    const state = join(repo.dir, '.sail-runs', 'fake', 'tickets.json');
    const seed = JSON.parse(readFileSync(join(repo.dir, '.sail', 'fake', 'tickets.json'), 'utf8'));
    seed.tickets[0].title = 'Renamed since';
    mkdirSync(join(repo.dir, '.sail-runs', 'fake'), { recursive: true });
    writeFileSync(state, JSON.stringify(seed));
    const { workspace } = w.adapters.ports;
    const { url } = await workspace.repository();
    const fresh = branchFor('sail/', 'FAKE-1', 'Renamed since');
    const holder = { runId: 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N', runDir: join(w.runs, 'by-hand'), pid: process.pid };
    expect((await workspace.lease(url, fresh, holder)).leased).toBe(true);
    await w.dispatcher().tick();
    expect([spawnedKeys(w.spawner), states(w.store)]).toEqual([[], ['FAKE-1 queued 0']]);
    expect(eventsOf(w.runs, 'queue:skipped_leased')).toEqual([
      { dedupKey: 'ticket:FAKE-1', branch: fresh, heldBy: holder.runId },
    ]);
  });
});

// Reconcile (DECISIONS D4-D6): what a dispatcher does with a dispatched run it finds alive, dead, stopped, or resumed.

test("a resume whose process ends with its run still suspended parks the item with its log's last line and resumes nothing more, while a new dispatcher over the same queue resumes it once", async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1);
    const first = w.dispatcher();
    await first.tick();
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'interrupted' });
    await first.tick();
    const { runId } = w.spawner.run('FAKE-1');
    expect(w.spawner.resumes.map((resume) => resume.runId)).toEqual([runId]);
    const gone = `sail resume: run ${runId}'s workspace can't be reopened: the workspace is gone (invalid)`;
    w.spawner.endResume(runId, { status: 'suspended', stopReason: 'interrupted', log: gone });
    const reopened = openQueue({ runsDir: w.runs, workflow: 'a', label: 'sail', now: w.clock });
    if ('refused' in reopened) throw new Error(reopened.refused);
    const again = w.dispatcher(reopened);
    await again.tick();
    const resumedAgain = w.spawner.resumes.length;
    w.spawner.endResume(runId, { status: 'suspended', stopReason: 'interrupted', log: 'sail resume: it failed again' });
    await again.tick();
    await again.tick();
    expect({
      resumedAgain,
      resumes: w.spawner.resumes.length,
      item: reopened.snapshot().items.map(({ state, attempts, reason }) => ({ state, attempts, reason })),
      parked: eventsOf(w.runs, 'queue:parked'),
      spawned: spawnedKeys(w.spawner),
      issues: queueEventIssues(queueDir(w.runs, 'a')),
    }).toEqual({
      resumedAgain: 2,
      resumes: 2,
      item: [{ state: 'parked', attempts: 1, reason: 'its resume failed: sail resume: it failed again' }],
      parked: [{ dedupKey: 'ticket:FAKE-1', attempts: 1, reason: 'its resume failed: sail resume: it failed again' }],
      spawned: ['FAKE-1'],
      issues: [],
    });
  });
});

test("a resume that dies without logging parks the item with its exit, not with the original run's last line", async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1);
    await w.dispatcher().tick();
    const { runId, workflow } = w.spawner.run('FAKE-1');
    const log = dispatchLog(w.runs, workflow, runId);
    mkdirSync(dirname(log), { recursive: true });
    writeFileSync(log, "the original run's last line\n");
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'interrupted' });
    const dispatcher = w.dispatcher(w.store);
    await dispatcher.tick();
    w.spawner.endResume(runId, { status: 'suspended', stopReason: 'interrupted', code: 1 });
    await Bun.sleep(0);
    await dispatcher.tick();
    await dispatcher.tick();
    const reason = 'its resume failed: it exited 1';
    expect({
      item: w.store.snapshot().items.map(({ state, reason }) => ({ state, reason })),
      parked: eventsOf(w.runs, 'queue:parked').map(({ reason }) => reason),
    }).toEqual({ item: [{ state: 'parked', reason }], parked: [reason] });
  });
});

test("a new dispatcher's first tick adopts each live run once with run:adopted, leaves a live run's control file to the run, adopts a dead pid whose lease a live process holds under that pid, and starts nothing over the cap", async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 4, 3);
    await w.dispatcher().tick();
    const [run1, run2, run3] = ['FAKE-1', 'FAKE-2', 'FAKE-3'].map((key) => w.spawner.run(key).runId);
    const dirOf = (runId = '') => join(w.runs, runId);
    for (const runId of [run1, run2]) mkdirSync(dirOf(runId), { recursive: true });
    requestStop(dirOf(run2));
    // FAKE-3's process is gone, and a resume another process started holds its lease.
    await w.spawner.end('FAKE-3', { status: 'running' });
    const { url } = await w.adapters.ports.workspace.repository();
    const branch = branchFor('sail/', 'FAKE-3', 'Ticket FAKE-3');
    writeFileSync(join(dirOf(run3), 'run.json'), `${JSON.stringify({ branch, repository: { url } })}\n`);
    const holder = { runId: run3 ?? '', runDir: dirOf(run3), pid: process.pid };
    expect((await w.adapters.ports.workspace.lease(url, branch, holder)).leased).toBe(true);

    const reopened = openQueue({ runsDir: w.runs, workflow: 'a', label: 'sail', now: w.clock });
    if ('refused' in reopened) throw new Error(reopened.refused);
    const again = w.dispatcher(reopened);
    await again.tick();
    await again.tick();
    const control = (runId = '') =>
      existsSync(join(dirOf(runId), 'CONTROL')) ? readFileSync(join(dirOf(runId), 'CONTROL'), 'utf8') : 'none';
    expect({
      adopted: eventsOf(w.runs, 'run:adopted'),
      control: [control(run1), control(run2)],
      spawned: spawnedKeys(w.spawner),
      resumes: w.spawner.resumes.length,
      inFlight: again.inFlight(),
      pid: reopened.snapshot().items[2]?.pid,
    }).toEqual({
      adopted: [
        { dedupKey: 'ticket:FAKE-1', run: run1, pid: FAKE_PID },
        { dedupKey: 'ticket:FAKE-2', run: run2, pid: FAKE_PID + 1 },
        { dedupKey: 'ticket:FAKE-3', run: run3, pid: process.pid },
      ],
      control: ['none', 'stopped\n'],
      spawned: ['FAKE-1', 'FAKE-2', 'FAKE-3'],
      resumes: 0,
      inFlight: 3,
      pid: process.pid,
    });
    await w.spawner.end('FAKE-1');
    await again.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-3', 'FAKE-4']);
    expect(queueEventIssues(queueDir(w.runs, 'a'))).toEqual([]);
  });
});

/** Ends `ticketKey`'s run as `running` with a dead pid, its `run.json` naming the branch and remote its lease is keyed by. */
async function endRunning(w: World, ticketKey: string) {
  await w.spawner.end(ticketKey, { status: 'running' });
  const { url } = await w.adapters.ports.workspace.repository();
  const branch = branchFor('sail/', ticketKey, `Ticket ${ticketKey}`);
  const dir = join(w.runs, w.spawner.run(ticketKey).runId);
  writeFileSync(join(dir, 'run.json'), `${JSON.stringify({ branch, repository: { url } })}\n`);
  return branch;
}

/** A workspace whose `holder` throws `fail()`'s error, when it gives one, for `branch()`'s branch. */
const failingHolder = (branch: () => string | undefined, fail: () => Error | undefined) => (own: WorkspacePort) => ({
  ...own,
  holder: (remote: string, name: string) => {
    const error = name === branch() ? fail() : undefined;
    if (error !== undefined) throw error;
    return own.holder(remote, name);
  },
});

test("a dispatched item whose lease can't be read is left as it was and said once, while the other items settle, the next due item starts, and it settles once its lease reads again", async () => {
  await withTempRepo(async (repo) => {
    let broken: string | undefined;
    let unreadable = true;
    const w = await world(repo, 3, 2, {
      workspace: failingHolder(
        () => broken,
        () => (unreadable ? new PortError('workspace', 'lease', 'invalid', 'lease.json: Unexpected token') : undefined),
      ),
    });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    broken = await endRunning(w, 'FAKE-1');
    await w.spawner.end('FAKE-2');
    await dispatcher.tick();
    await dispatcher.tick();
    expect({
      states: states(w.store),
      spawned: spawnedKeys(w.spawner),
      resumes: w.spawner.resumes.length,
      errors: w.errors,
    }).toEqual({
      states: ['FAKE-1 dispatched 1', 'FAKE-2 done 1', 'FAKE-3 dispatched 1'],
      spawned: ['FAKE-1', 'FAKE-2', 'FAKE-3'],
      resumes: 0,
      errors: ['ticket:FAKE-1 was not settled: workspace.lease: lease.json: Unexpected token (invalid)'],
    });
    unreadable = false;
    await dispatcher.tick();
    expect(w.spawner.resumes.map(({ runId }) => runId)).toEqual([w.spawner.run('FAKE-1').runId]);
    expect(eventsOf(w.runs, 'run:resumed').map((event) => event.dedupKey)).toEqual(['ticket:FAKE-1']);
    expect(states(w.store)).toEqual(['FAKE-1 dispatched 1', 'FAKE-2 done 1', 'FAKE-3 dispatched 1']);
  });
});

test('a lease that reads again and later fails with the same message is said again', async () => {
  await withTempRepo(async (repo) => {
    let broken: string | undefined;
    let unreadable = true;
    const w = await world(repo, 1, 1, {
      workspace: failingHolder(
        () => broken,
        () => (unreadable ? new PortError('workspace', 'lease', 'invalid', 'lease.json: Unexpected token') : undefined),
      ),
    });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    broken = await endRunning(w, 'FAKE-1');
    await dispatcher.tick();
    unreadable = false;
    await dispatcher.tick();
    const runId = w.spawner.run('FAKE-1').runId;
    expect(w.spawner.resumes.map((each) => each.runId)).toEqual([runId]);
    w.spawner.endResume(runId, { status: 'running' });
    unreadable = true;
    await dispatcher.tick();
    const message = 'ticket:FAKE-1 was not settled: workspace.lease: lease.json: Unexpected token (invalid)';
    expect(w.errors).toEqual([message, message]);
  });
});

test('a new dispatcher whose first settle meets an unreadable lease adopts each live run once across ticks', async () => {
  await withTempRepo(async (repo) => {
    let broken: string | undefined;
    const w = await world(repo, 3, 3, {
      workspace: failingHolder(
        () => broken,
        () => new PortError('workspace', 'lease', 'unavailable', 'lease.json: EACCES'),
      ),
    });
    await w.dispatcher().tick();
    const [run1, run2] = ['FAKE-1', 'FAKE-2'].map((key) => w.spawner.run(key).runId);
    broken = await endRunning(w, 'FAKE-3');
    const reopened = openQueue({ runsDir: w.runs, workflow: 'a', label: 'sail', now: w.clock });
    if ('refused' in reopened) throw new Error(reopened.refused);
    const again = w.dispatcher(reopened);
    for (let tick = 0; tick < 3; tick += 1) await again.tick();
    expect(eventsOf(w.runs, 'run:adopted')).toEqual([
      { dedupKey: 'ticket:FAKE-1', run: run1, pid: FAKE_PID },
      { dedupKey: 'ticket:FAKE-2', run: run2, pid: FAKE_PID + 1 },
    ]);
  });
});

test('a settle that throws something other than a PortError rejects the tick, and the next tick adopts nothing again', async () => {
  await withTempRepo(async (repo) => {
    let broken: string | undefined;
    let thrown = true;
    const w = await world(repo, 2, 2, {
      workspace: failingHolder(
        () => broken,
        () => {
          if (!thrown) return undefined;
          thrown = false;
          return new Error('a bug');
        },
      ),
    });
    await w.dispatcher().tick();
    const run1 = w.spawner.run('FAKE-1').runId;
    broken = await endRunning(w, 'FAKE-2');
    const reopened = openQueue({ runsDir: w.runs, workflow: 'a', label: 'sail', now: w.clock });
    if ('refused' in reopened) throw new Error(reopened.refused);
    const again = w.dispatcher(reopened);
    await expect(again.tick()).rejects.toThrow('a bug');
    await again.tick();
    expect(eventsOf(w.runs, 'run:adopted')).toEqual([{ dedupKey: 'ticket:FAKE-1', run: run1, pid: FAKE_PID }]);
  });
});

test('a stopped run parks its item at once with the run named, and it is never retried', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    const { runId } = w.spawner.run('FAKE-1');
    await w.spawner.end('FAKE-1', { status: 'failed', stopReason: 'stopped' });
    await dispatcher.tick();
    w.clock.advance(60 * 60_000);
    await dispatcher.tick();
    expect({
      items: states(w.store),
      reason: w.store.snapshot().items[0]?.reason,
      parked: eventsOf(w.runs, 'queue:parked'),
      spawned: spawnedKeys(w.spawner),
      settled: w.settled.map(({ ticketKey, outcome }) => `${ticketKey} ${outcome}`),
    }).toEqual({
      items: ['FAKE-1 parked 1'],
      reason: `run ${runId} was stopped`,
      parked: [{ dedupKey: 'ticket:FAKE-1', attempts: 1, reason: `run ${runId} was stopped` }],
      spawned: ['FAKE-1'],
      settled: ['FAKE-1 parked'],
    });
  });
});

test('settling an item deletes the hand-off its run never took: a refused start, a completed run and a stopped run, each with its own run id', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 3, 3, { claiming: false });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    const ids = ['FAKE-1', 'FAKE-2', 'FAKE-3'].map((key) => w.spawner.run(key).runId);
    const handOffs = () => ids.map((id) => existsSync(handOffFile(w.runs, id)));
    for (const [index, id] of ids.entries())
      writeFileSync(handOffFile(w.runs, id), index === 2 ? 'stopped\n' : 'pause\n');
    const before = handOffs();
    await w.spawner.end('FAKE-1', { refused: 'sail FAKE-1: refused' });
    await w.spawner.end('FAKE-2');
    await w.spawner.end('FAKE-3', { status: 'failed', stopReason: 'stopped' });
    await dispatcher.tick();
    expect({ before, after: handOffs(), items: states(w.store) }).toEqual({
      before: [true, true, true],
      after: [false, false, false],
      items: ['FAKE-1 failed 1', 'FAKE-2 done 1', 'FAKE-3 parked 1'],
    });
  });
});

test('a start refused with a stop waiting in its hand-off parks its item as stopped, never retried, and deletes the hand-off (review R1)', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1, { claiming: false });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    const { runId } = w.spawner.run('FAKE-1');
    writeFileSync(handOffFile(w.runs, runId), 'stopped\n');
    await w.spawner.end('FAKE-1', { refused: 'sail FAKE-1: the workspace could not be made' });
    await dispatcher.tick();
    w.clock.advance(60 * 60_000);
    await dispatcher.tick();
    expect({
      items: states(w.store),
      reason: w.store.snapshot().items[0]?.reason,
      spawned: spawnedKeys(w.spawner),
      handOff: existsSync(handOffFile(w.runs, runId)),
    }).toEqual({
      items: ['FAKE-1 parked 1'],
      reason: `run ${runId} was stopped: its start was refused: sail FAKE-1: the workspace could not be made`,
      spawned: ['FAKE-1'],
      handOff: false,
    });
  });
});

test('a run left to resume keeps its hand-off: only a settled item has it deleted', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    const { runId } = w.spawner.run('FAKE-1');
    writeFileSync(handOffFile(w.runs, runId), 'stopped\n');
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'interrupted' });
    await dispatcher.tick();
    expect({
      resumes: w.spawner.resumes.map((resume) => resume.runId),
      handOff: readFileSync(handOffFile(w.runs, runId), 'utf8'),
    }).toEqual({ resumes: [runId], handOff: 'stopped\n' });
  });
});

test('a dispatcher whose cap was lowered resumes dead runs within it: one at a time, the next once the first has ended (review R3-4)', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 2, 2);
    await w.dispatcher().tick();
    const [run1, run2] = ['FAKE-1', 'FAKE-2'].map((key) => w.spawner.run(key).runId);
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'interrupted' });
    await w.spawner.end('FAKE-2', { status: 'suspended', stopReason: 'interrupted' });
    const reopened = openQueue({ runsDir: w.runs, workflow: 'a', label: 'sail', now: w.clock });
    if ('refused' in reopened) throw new Error(reopened.refused);
    const lowered = createDispatcher({
      workflow: 'a',
      label: 'sail',
      maxConcurrentRuns: 1,
      branchPrefix: 'sail/',
      runsDir: w.runs,
      root: repo.dir,
      store: reopened,
      ticketSource: w.ticketSource,
      codeHost: w.adapters.ports.codeHost,
      workspace: w.adapters.ports.workspace,
      env: repo.env,
      now: w.clock,
      usageLimitBackoffMs: BACKOFF,
      portUnavailableBackoffMs: PORT_BACKOFF,
      spawn: w.spawner.spawn,
      resume: w.spawner.resume,
      isAlive: w.spawner.isAlive,
    });
    await lowered.tick();
    const first = { resumes: w.spawner.resumes.map((resume) => resume.runId), inFlight: lowered.inFlight() };
    w.spawner.endResume(run1 ?? '');
    await lowered.tick();
    expect({ first, after: w.spawner.resumes.map((resume) => resume.runId) }).toEqual({
      first: { resumes: [run1 ?? ''], inFlight: 1 },
      after: [run1 ?? '', run2 ?? ''],
    });
  });
});

// Forced items (DECISIONS D9): dispatched without the re-check, and started with --force; the lease still holds them.

test('a forced item whose ticket lost its label, or is In Progress, is started with --force, an unforced one is still dropped, and a forced one whose branch is leased still waits', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 4, 4, { claiming: false });
    const state = join(repo.dir, '.sail-runs', 'fake', 'tickets.json');
    const seed = JSON.parse(readFileSync(join(repo.dir, '.sail', 'fake', 'tickets.json'), 'utf8'));
    seed.tickets[0].labels = [];
    seed.tickets[2].labels = [];
    mkdirSync(join(repo.dir, '.sail-runs', 'fake'), { recursive: true });
    writeFileSync(state, JSON.stringify(seed));
    expect((await w.ticketSource.claim('FAKE-2')).claimed).toBe(true);
    const byHand = await leaseByHand(w, 'FAKE-4');
    for (const key of ['FAKE-1', 'FAKE-2', 'FAKE-4']) {
      w.store.drop(`ticket:${key}`, 'to be added again, forced');
      w.store.add([await w.ticketSource.get(key)], { forced: true });
    }
    await w.dispatcher().tick();
    expect({
      started: w.spawner.runs.map((run) => [run.ticketKey, run.force]),
      items: states(w.store),
      dropped: eventsOf(w.runs, 'queue:dropped').filter((event) => event.reason !== 'to be added again, forced'),
      skipped: eventsOf(w.runs, 'queue:skipped_leased'),
    }).toEqual({
      started: [
        ['FAKE-1', true],
        ['FAKE-2', true],
      ],
      items: ['FAKE-1 dispatched 1', 'FAKE-2 dispatched 1', 'FAKE-4 queued 0'],
      dropped: [{ dedupKey: 'ticket:FAKE-3', reason: "it is not designated: it carries no 'sail' label" }],
      skipped: [{ dedupKey: 'ticket:FAKE-4', branch: byHand.branch, heldBy: byHand.holder.runId }],
    });
  });
});

// A ticket the item's own run claimed stays eligible once that run failed: its retry and its requeue start again, forced.

test('a ticket its own run claimed and then failed is retried with --force, not dropped', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    await w.spawner.claims();
    await w.spawner.end('FAKE-1', { status: 'failed', stopReason: 'stage_error' });
    await dispatcher.tick();
    w.clock.advance(FIVE_MINUTES);
    await dispatcher.tick();
    await w.spawner.claims();
    expect(w.spawner.runs.map((run) => [run.ticketKey, run.force])).toEqual([
      ['FAKE-1', false],
      ['FAKE-1', true],
    ]);
    expect(eventsOf(w.runs, 'queue:dropped')).toEqual([]);
    expect(states(w.store)).toEqual(['FAKE-1 dispatched 2']);
  });
});

test('a failed run whose ticket was handed over is dropped as undesignated, not retried', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    await w.spawner.claims();
    await w.ticketSource.removeLabel('FAKE-1', 'sail');
    await w.ticketSource.addLabel('FAKE-1', 'needs-human');
    await w.ticketSource.update('FAKE-1', { state: 'unstarted' });
    await w.spawner.end('FAKE-1', { status: 'failed', stopReason: 'workflow_failed' });
    await dispatcher.tick();
    w.clock.advance(FIVE_MINUTES);
    await dispatcher.tick();
    expect(w.spawner.runs.map((run) => [run.ticketKey, run.force])).toEqual([['FAKE-1', false]]);
    expect(eventsOf(w.runs, 'queue:dropped')).toEqual([
      { dedupKey: 'ticket:FAKE-1', reason: "it is not designated: it carries no 'sail' label" },
    ]);
    expect(states(w.store)).toEqual([]);
  });
});

test('a parked item whose run claimed its ticket and was stopped runs again with --force once requeued', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    await w.spawner.claims();
    await w.spawner.end('FAKE-1', { status: 'failed', stopReason: 'stopped' });
    await dispatcher.tick();
    expect(states(w.store)).toEqual(['FAKE-1 parked 1']);
    w.store.requeue('ticket:FAKE-1', 'requeued by hand');
    await dispatcher.tick();
    await w.spawner.claims();
    expect(w.spawner.runs.map((run) => [run.ticketKey, run.force])).toEqual([
      ['FAKE-1', false],
      ['FAKE-1', true],
    ]);
    expect(eventsOf(w.runs, 'queue:dropped')).toEqual([]);
  });
});

test('a started ticket not claimed by a failed run of this clone is still dropped', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 3, 3, { claiming: false });
    const ended = (runId: string, status: 'completed' | 'failed') => {
      const dir = join(w.runs, runId);
      mkdirSync(dir, { recursive: true });
      writeStatus(dir, status, status === 'failed' ? 'stage_error' : undefined);
    };
    expect((await w.ticketSource.claim('FAKE-1')).claimed).toBe(true);
    expect((await w.ticketSource.claim('FAKE-2')).claimed).toBe(true);
    await w.ticketSource.comment('FAKE-2', claimComment('FAKE-2-elsewhere'));
    expect((await w.ticketSource.claim('FAKE-3')).claimed).toBe(true);
    await w.ticketSource.comment('FAKE-3', claimComment('FAKE-3-done'));
    ended('FAKE-3-done', 'completed');
    await w.dispatcher().tick();
    expect(spawnedKeys(w.spawner)).toEqual([]);
    expect(eventsOf(w.runs, 'queue:dropped')).toEqual([
      { dedupKey: 'ticket:FAKE-1', reason: 'it is In Progress' },
      { dedupKey: 'ticket:FAKE-2', reason: 'it is In Progress' },
      { dedupKey: 'ticket:FAKE-3', reason: 'it is In Progress' },
    ]);
  });
});

test('a forced item is forced for its first start only: once its run failed, its retry re-checks the ticket and drops it when another run took it to In Review, while a forced first start still starts In Progress', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 2, 2, { claiming: false });
    expect((await w.ticketSource.claim('FAKE-2')).claimed).toBe(true);
    for (const key of ['FAKE-1', 'FAKE-2']) {
      w.store.drop(`ticket:${key}`, 'to be added again, forced');
      w.store.add([await w.ticketSource.get(key)], { forced: true });
    }
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    const firstStarts = w.spawner.runs.map((run) => [run.ticketKey, run.force]);
    await w.spawner.end('FAKE-1', { status: 'failed', stopReason: 'stage_error' });
    await dispatcher.tick();
    // Run by hand meanwhile: it completed, opened its pull request and moved the ticket on.
    await w.ticketSource.update('FAKE-1', { state: 'in-review' });
    w.clock.advance(FIVE_MINUTES);
    await dispatcher.tick();
    expect({
      firstStarts,
      started: spawnedKeys(w.spawner),
      items: states(w.store),
      dropped: eventsOf(w.runs, 'queue:dropped').filter((event) => event.reason !== 'to be added again, forced'),
    }).toEqual({
      firstStarts: [
        ['FAKE-1', true],
        ['FAKE-2', true],
      ],
      started: ['FAKE-1', 'FAKE-2'],
      items: ['FAKE-2 dispatched 1'],
      dropped: [{ dedupKey: 'ticket:FAKE-1', reason: 'it is In Review' }],
    });
  });
});

// Pull requests (14.2's D10): the lease on the queued branch first, from the queue alone, then a re-check of the pull
// request through the CodeHost, and a run pinned to the queued head sha.

const PR_BRANCH = 'sail/FAKE-1-add-a-greeting';

/**
 * The stub with pull request 1 from `PR_BRANCH`, queued in workflow `r`'s queue at its head sha, and a dispatcher of `r`
 * whose CodeHost counts its reads and answers each with `change` over the fake's answer, or throws it.
 */
async function prWorld(repo: TempRepo) {
  const sail = writeStub(repo.dir);
  const headSha = commitBranch(repo, PR_BRANCH);
  seedPullRequests(sail, repo, [{ number: 1, head: PR_BRANCH, title: 'Add a greeting', ticketKey: 'FAKE-1' }]);
  const adapters = await fakeAdapters(repo.dir);
  const runs = join(repo.dir, '.sail-runs');
  const clock = manualClock(START);
  const store = openQueue({ runsDir: runs, workflow: 'r', label: 'sail', now: clock });
  if ('refused' in store) throw new Error(store.refused);
  const own = adapters.ports.codeHost;
  store.addPullRequests(await own.listDesignated('sail'));
  const reads = { count: 0, change: {} as Partial<PullRequestDetails> | Error };
  const codeHost: CodeHost = {
    ...own,
    async getPullRequest(number) {
      reads.count++;
      if (reads.change instanceof Error) throw reads.change;
      return { ...(await own.getPullRequest(number)), ...reads.change };
    },
  };
  const spawner = fakeSpawner(runs);
  const settled: Settled[] = [];
  const dispatcher = createDispatcher({
    workflow: 'r',
    label: 'sail',
    maxConcurrentRuns: 1,
    branchPrefix: 'sail/',
    runsDir: runs,
    root: repo.dir,
    store,
    ticketSource: adapters.ports.ticketSource,
    codeHost,
    workspace: adapters.ports.workspace,
    env: repo.env,
    now: clock,
    usageLimitBackoffMs: BACKOFF,
    portUnavailableBackoffMs: PORT_BACKOFF,
    spawn: spawner.spawn,
    resume: spawner.resume,
    isAlive: spawner.isAlive,
    onSettled: (each) => settled.push(each),
  });
  const items = () => store.snapshot().items.map((item) => `${sourceKey(item)} ${item.state} ${item.attempts}`);
  const typed = (type: string) =>
    queueEvents(queueDir(runs, 'r'))
      .filter((event) => event.type === type)
      .map(({ seq, ts, workflow, type: _, ...event }) => event);
  return {
    headSha,
    sha7: headSha.slice(0, 7),
    runs,
    store,
    reads,
    spawner,
    settled,
    dispatcher,
    items,
    typed,
    workspace: adapters.ports.workspace,
  };
}

test('a pull-request item whose branch a live run leases waits with one queue:skipped_leased, no attempt and no read of the pull request, then starts as #<n> pinned to its head sha once the lease is released', async () => {
  await withTempRepo(async (repo) => {
    const w = await prWorld(repo);
    const { url } = await w.workspace.repository();
    const ticketRun = { runId: 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N', runDir: join(w.runs, 'by-hand'), pid: process.pid };
    await w.workspace.lease(url, PR_BRANCH, ticketRun);
    await w.dispatcher.tick();
    await w.dispatcher.tick();
    const waited = {
      spawned: w.spawner.runs.length,
      reads: w.reads.count,
      items: w.items(),
      skipped: w.typed('queue:skipped_leased'),
    };
    await w.workspace.releaseLease(url, PR_BRANCH, ticketRun.runId);
    await w.dispatcher.tick();
    expect({
      waited,
      runs: w.spawner.runs.map((run) => [run.pr, run.ticketKey, /^pr-1-[0-9A-Z]{26}$/.test(run.runId)]),
      reads: w.reads.count,
      items: w.items(),
    }).toEqual({
      waited: {
        spawned: 0,
        reads: 0,
        items: [`#1@${w.sha7} queued 0`],
        skipped: [{ dedupKey: `pr:1@${w.sha7}`, branch: PR_BRANCH, heldBy: ticketRun.runId }],
      },
      runs: [[{ number: 1, headSha: w.headSha }, undefined, true]],
      reads: 1,
      items: [`#1@${w.sha7} dispatched 1`],
    });
  });
});

test.each<[string, Partial<PullRequestDetails>, (sha7: string) => string]>([
  ['closed', { state: 'closed' }, () => 'it is closed'],
  ['merged', { state: 'merged' }, () => 'it is merged'],
  ['a draft', { draft: true }, () => 'it is a draft'],
  ['unlabelled', { labels: [] }, () => "it is not designated: it carries no 'sail' label"],
  ['a fork', { fork: true }, () => 'it comes from a fork'],
  ['moved to another sha', { headSha: 'b'.repeat(40) }, () => 'its head moved to bbbbbbb: the next poll queues it'],
])('a pull request that is %s by its dispatch is dropped with the reason, and never run', async (_, change, reason) => {
  await withTempRepo(async (repo) => {
    const w = await prWorld(repo);
    w.reads.change = change;
    await w.dispatcher.tick();
    expect({
      dropped: w.typed('queue:dropped'),
      items: w.items(),
      spawned: w.spawner.runs.length,
    }).toEqual({ dropped: [{ dedupKey: `pr:1@${w.sha7}`, reason: reason(w.sha7) }], items: [], spawned: 0 });
  });
});

test('a pull request labelled in another case by its dispatch is dispatched, not dropped', async () => {
  await withTempRepo(async (repo) => {
    const w = await prWorld(repo);
    w.reads.change = { labels: ['SAIL'] };
    await w.dispatcher.tick();
    expect({ dropped: w.typed('queue:dropped'), items: w.items(), spawned: w.spawner.runs.length }).toEqual({
      dropped: [],
      items: [`#1@${w.sha7} dispatched 1`],
      spawned: 1,
    });
  });
});

test('a re-check of a pull request that fails unavailable fails its item with no attempt counted, and starts nothing', async () => {
  await withTempRepo(async (repo) => {
    const w = await prWorld(repo);
    w.reads.change = new PortError('codeHost', 'getPullRequest', 'unavailable', 'the host is down');
    await w.dispatcher.tick();
    const [item] = w.store.snapshot().items;
    expect({
      items: w.items(),
      reason: item?.reason,
      spawned: w.spawner.runs.length,
      settled: w.settled.map((each) => each.pr),
    }).toEqual({
      items: [`#1@${w.sha7} failed 0`],
      reason: 'codeHost.getPullRequest: the host is down (unavailable)',
      spawned: 0,
      settled: [{ number: 1, headSha: w.headSha }],
    });
  });
});

test('under pickUp [Todo], a queued ticket now in Backlog is dropped as Backlog and never spawned', async () => {
  await withTempRepo(async (repo) => {
    const state = join(repo.dir, '.sail-runs', 'fake', 'tickets.json');
    const seedPath = join(repo.dir, '.sail', 'fake', 'tickets.json');
    const w = await world(repo, 2, 2, {
      source: () => createFakeTicketSource({ seed: seedPath, state, pickUp: ['Todo'], now: () => new Date(START) }),
    });
    const seed = JSON.parse(readFileSync(seedPath, 'utf8'));
    seed.tickets[0].state = { type: 'unstarted', name: 'Backlog' };
    mkdirSync(join(repo.dir, '.sail-runs', 'fake'), { recursive: true });
    writeFileSync(state, JSON.stringify(seed));
    await w.dispatcher().tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-2']);
    expect(eventsOf(w.runs, 'queue:dropped')).toEqual([{ dedupKey: 'ticket:FAKE-1', reason: 'it is Backlog' }]);
  });
});

test('with one slot, a ticket whose priority was raised after it was queued is dispatched before the ones queued earlier', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 3, 1);
    w.store.add([ticket('FAKE-3', { priority: 'urgent' })]);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-3']);
    expect(states(w.store)).toEqual(['FAKE-3 dispatched 1', 'FAKE-1 queued 0', 'FAKE-2 queued 0']);
  });
});

// The cap counts runs started by hand too (ADW-201): the workflow's live runs in the clone that no dispatched item owns.

const MANUAL = 'FAKE-9-01M3BWNZM08Q4T6V2XRJ5KWD3A';

/** A live run of `workflow` in the world's clone, started by hand: its branch leased to this process. */
const manualRun = (w: World, repo: TempRepo, workflow = 'a', runId = MANUAL) =>
  writeLiveRun(repo.dir, { workflow, ticketKey: 'FAKE-9', runId, adapters: w.adapters });

test('a live manual run fills a cap of 1: nothing starts across ticks, and once it ends the next tick starts the first due item', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 2, 1);
    const manual = await manualRun(w, repo);
    const dispatcher = w.dispatcher();
    try {
      await dispatcher.tick();
      await dispatcher.tick();
      expect(spawnedKeys(w.spawner)).toEqual([]);
    } finally {
      await manual.release();
    }
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1']);
    expect(states(w.store)).toEqual(['FAKE-1 dispatched 1', 'FAKE-2 queued 0']);
  });
});

test('one live manual run leaves a cap of 2 one slot: one item starts', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 3, 2);
    const manual = await manualRun(w, repo);
    try {
      const dispatcher = w.dispatcher();
      await dispatcher.tick();
      expect([spawnedKeys(w.spawner), dispatcher.inFlight()]).toEqual([['FAKE-1'], 1]);
    } finally {
      await manual.release();
    }
  });
});

test('a dead run whose resume is due waits while a live manual run fills the cap, and is resumed once it ends', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'interrupted' });
    const manual = await manualRun(w, repo);
    try {
      await dispatcher.tick();
      expect(w.spawner.resumes).toEqual([]);
    } finally {
      await manual.release();
    }
    await dispatcher.tick();
    expect(w.spawner.resumes.map((each) => each.runId)).toEqual([w.spawner.run('FAKE-1').runId]);
  });
});

test('a suspended manual run, and a live run of another workflow, take no slot', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 2, 2);
    const suspended = await manualRun(w, repo);
    await suspended.suspend();
    const other = await manualRun(w, repo, 'b', 'FAKE-8-01M3BWNZM08Q4T6V2XRJ5KWD3B');
    try {
      await w.dispatcher().tick();
      expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    } finally {
      await suspended.release();
      await other.release();
    }
  });
});

// A held run (`sail stop --suspend`) keeps its slot (ADW-530), whoever started it.

/** Ends the dispatched run of `ticketKey` `suspended interrupted` and holds it, with a run header the count can read. */
async function holdDispatched(w: World, repo: TempRepo, ticketKey: string) {
  await w.spawner.end(ticketKey, { status: 'suspended', stopReason: 'interrupted' });
  const held = await manualRun(w, repo, 'a', w.spawner.run(ticketKey).runId);
  await held.hold();
  return held;
}

test('with a cap of 1, a held dispatched run fills its slot: ticks start and resume nothing', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 2, 1);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    const held = await holdDispatched(w, repo, 'FAKE-1');
    try {
      await dispatcher.tick();
      await dispatcher.tick();
      expect({ spawned: spawnedKeys(w.spawner), resumes: w.spawner.resumes }).toEqual({
        spawned: ['FAKE-1'],
        resumes: [],
      });
      expect(states(w.store)).toEqual(['FAKE-1 dispatched 1', 'FAKE-2 queued 0']);
    } finally {
      await held.release();
    }
  });
});

test('once the held run is resumed nothing starts, and when it completes the next tick dispatches the queued item', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 2, 1);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    const held = await holdDispatched(w, repo, 'FAKE-1');
    await held.release();
    // The resume's own process, which the dispatcher adopts, ends with the run.
    const process_ = Bun.spawn(['sleep', '30']);
    const runId = w.spawner.run('FAKE-1').runId;
    const resumed = await writeLiveRun(repo.dir, {
      workflow: 'a',
      ticketKey: 'FAKE-9',
      runId,
      adapters: w.adapters,
      pid: process_.pid,
    });
    try {
      releaseRunHold(resumed.runDir);
      await dispatcher.tick();
      expect({ spawned: spawnedKeys(w.spawner), resumes: w.spawner.resumes }).toEqual({
        spawned: ['FAKE-1'],
        resumes: [],
      });
      writeStatus(resumed.runDir, 'completed');
      await resumed.release();
    } finally {
      process_.kill();
      await process_.exited;
    }
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
  });
});

test('a held manual run fills a cap of 1, and leaves a cap of 2 one slot', async () => {
  await withTempRepo(async (repo) => {
    const one = await world(repo, 2, 1);
    const held = await manualRun(one, repo);
    try {
      await held.hold();
      await one.dispatcher().tick();
      expect(spawnedKeys(one.spawner)).toEqual([]);
    } finally {
      await held.release();
    }
  });
  await withTempRepo(async (repo) => {
    const two = await world(repo, 3, 2);
    const held = await manualRun(two, repo);
    try {
      await held.hold();
      await two.dispatcher().tick();
      expect(spawnedKeys(two.spawner)).toEqual(['FAKE-1']);
    } finally {
      await held.release();
    }
  });
});

test('a held dispatched run that is then stopped frees its slot: its item is parked and the next is dispatched', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 2, 1);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    const held = await holdDispatched(w, repo, 'FAKE-1');
    try {
      await dispatcher.tick();
      expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1']);
      writeStatus(held.runDir, 'failed', 'stopped');
      await dispatcher.tick();
      expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
      expect(states(w.store)).toEqual(['FAKE-1 parked 1', 'FAKE-2 dispatched 1']);
    } finally {
      await held.release();
    }
  });
});

test('a run that is held and still alive fills one slot, not two', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 3, 2);
    const alive = await manualRun(w, repo);
    try {
      holdRun(alive.runDir);
      await w.dispatcher().tick();
      expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1']);
    } finally {
      await alive.release();
    }
  });
});

test('a dispatched run held while its process is still alive fills one slot, not two: a cap of 2 still dispatches one item (review R1)', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 3, 2);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    // FAKE-1's process lives on while its run is suspended and held, as one shutting down after `sail stop --suspend`.
    const held = await manualRun(w, repo, 'a', w.spawner.run('FAKE-1').runId);
    try {
      await held.hold();
      await w.spawner.end('FAKE-2');
      await dispatcher.tick();
      expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-3']);
    } finally {
      await held.release();
    }
  });
});

test('a dispatched run suspended with no hold is resumed at a cap of 2 beside a held run, and waits at a cap of 1', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 2);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'interrupted' });
    const held = await manualRun(w, repo);
    try {
      await held.hold();
      await dispatcher.tick();
      expect(w.spawner.resumes.map((each) => each.runId)).toEqual([w.spawner.run('FAKE-1').runId]);
    } finally {
      await held.release();
    }
  });
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'interrupted' });
    const held = await manualRun(w, repo);
    try {
      await held.hold();
      await dispatcher.tick();
      expect(w.spawner.resumes).toEqual([]);
    } finally {
      await held.release();
    }
    writeStatus(held.runDir, 'completed');
    await dispatcher.tick();
    expect(w.spawner.resumes.map((each) => each.runId)).toEqual([w.spawner.run('FAKE-1').runId]);
  });
});

test('a dispatched run whose directory also holds a live lease counts once', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 3, 2);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    const own = await manualRun(w, repo, 'a', w.spawner.run('FAKE-1').runId);
    try {
      await w.spawner.end('FAKE-2');
      await dispatcher.tick();
      expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-3']);
    } finally {
      await own.release();
    }
  });
});

test('live runs that cannot be counted start nothing, say so once, and dispatch goes on once they read', async () => {
  await withTempRepo(async (repo) => {
    let broken: string | undefined;
    let unreadable = true;
    const w = await world(repo, 2, 2, {
      workspace: failingHolder(
        () => broken,
        () => (unreadable ? new PortError('workspace', 'lease', 'invalid', 'lease.json: Unexpected token') : undefined),
      ),
    });
    const manual = await manualRun(w, repo);
    broken = manual.branch;
    try {
      const dispatcher = w.dispatcher();
      await dispatcher.tick();
      await dispatcher.tick();
      expect({ spawned: spawnedKeys(w.spawner), errors: w.errors }).toEqual({
        spawned: [],
        errors: ['the live runs of a were not counted: workspace.lease: lease.json: Unexpected token (invalid)'],
      });
      unreadable = false;
      await dispatcher.tick();
      expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1']);
    } finally {
      await manual.release();
    }
  });
});

// A dispatched start is an ordinary `sail <ticket> --workflow <name> --dispatch <run id>` process, so a rerun of a ticket
// whose branch an earlier run pushed continues that branch, as a start by hand does.

const dispatchSource = sharedSource();
afterAll(() => dispatchSource.release());

test('a dispatched rerun of a ticket whose branch is pushed starts from it, and its push is a fast-forward', async () => {
  await withTempRepo(async (repo) => {
    const from = await dispatchSource.copyInto(repo.dir);
    const branch = (
      readEvents(from.dir).find((event) => event.type === 'codehost:pushed') as { branch: string } | undefined
    )?.branch;
    // A dispatched run reads the `.sail/` committed on the default branch.
    repo.git('add', '.sail');
    repo.git('commit', '-q', '-m', 'definitions');
    const tip = repo.git('commit-tree', 'main^{tree}', '-p', 'main', '-m', 'work an earlier run pushed');
    repo.git('update-ref', `refs/heads/${branch}`, tip);
    const runId = 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3P';
    const runs = join(repo.dir, '.sail-runs');
    const spawned = spawnRun({
      root: repo.dir,
      runsDir: runs,
      workflow: 'ticket-to-pr',
      ticketKey: 'FAKE-1',
      runId,
      env: repo.env,
      force: true,
    });
    const code = await spawned.exited;
    const events = readEvents(join(runs, runId));
    const created = events.find((event) => event.type === 'workspace:created') as { baseSha: string } | undefined;
    const pushed = events.find((event) => event.type === 'codehost:pushed') as { headSha: string } | undefined;
    expect({ code, base: created?.baseSha, pushed: pushed?.headSha }).toEqual({ code: 0, base: tip, pushed: tip });
  });
}, 90_000);

/** Appends to run `runId`'s events a `run:suspended` on an unavailable port at the clock's time, after a port error. */
function suspendOnPort(w: World, runId: string) {
  const file = join(w.runs, runId, 'events.ndjson');
  const seq = existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').length : 0;
  const base = { ts: w.clock().toISOString(), runId };
  const lines = [
    {
      ...base,
      seq: seq + 1,
      type: 'error:port',
      key: 'publish#1',
      port: 'codeHost',
      op: 'push',
      code: 'unavailable',
      message: 'the fake code host is unreachable',
    },
    { ...base, seq: seq + 2, type: 'run:suspended', stopReason: 'port_unavailable', key: 'publish#1' },
  ];
  mkdirSync(join(w.runs, runId), { recursive: true });
  appendFileSync(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(''));
}

const PORT_REASON = 'publish#1 could not reach a provider: codeHost.push: the fake code host is unreachable';
const heldOf = (w: World, key: string) => w.store.snapshot().items.find((item) => sourceKey(item) === key)?.held;
const itemEvents = (runs: string, type: string) =>
  eventsOf(runs, type).map(({ dedupKey, until }) => ({ dedupKey, until }));

test('a run suspended on an unavailable port holds only its item for a minute, is resumed once queue:released, and a second suspension holds it for two', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 2, 2);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    const runId = w.spawner.run('FAKE-1').runId;
    suspendOnPort(w, runId);
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'port_unavailable' });
    await dispatcher.tick();
    const first = {
      held: eventsOf(w.runs, 'queue:held').map(({ dedupKey, until, run, reason }) => ({
        dedupKey,
        until,
        run,
        reason,
      })),
      item: heldOf(w, 'FAKE-1'),
      workflow: w.store.snapshot().held,
      resumes: w.spawner.resumes.length,
    };
    w.clock.advance(61_000);
    await dispatcher.tick();
    const second = {
      released: itemEvents(w.runs, 'queue:released'),
      item: heldOf(w, 'FAKE-1'),
      resumed: eventsOf(w.runs, 'run:resumed').map(({ dedupKey, from }) => [dedupKey, from]),
    };
    w.clock.advance(1000);
    suspendOnPort(w, runId);
    w.spawner.endResume(runId, { status: 'suspended', stopReason: 'port_unavailable' });
    await dispatcher.tick();
    expect({
      first,
      second,
      held: itemEvents(w.runs, 'queue:held'),
      item: heldOf(w, 'FAKE-1')?.until,
      workflow: w.store.snapshot().held,
      items: states(w.store).slice(0, 1),
      issues: queueEventIssues(queueDir(w.runs, 'a')),
    }).toEqual({
      first: {
        held: [{ dedupKey: 'ticket:FAKE-1', until: '2026-10-15T09:01:00.000Z', run: runId, reason: PORT_REASON }],
        item: { until: '2026-10-15T09:01:00.000Z', reason: PORT_REASON, at: START },
        workflow: undefined,
        resumes: 0,
      },
      second: {
        released: [{ dedupKey: 'ticket:FAKE-1', until: undefined }],
        item: undefined,
        resumed: [['ticket:FAKE-1', { status: 'suspended', stopReason: 'port_unavailable' }]],
      },
      held: [
        { dedupKey: 'ticket:FAKE-1', until: '2026-10-15T09:01:00.000Z' },
        { dedupKey: 'ticket:FAKE-1', until: '2026-10-15T09:03:02.000Z' },
      ],
      item: '2026-10-15T09:03:02.000Z',
      workflow: undefined,
      items: ['FAKE-1 dispatched 1'],
      issues: [],
    });
  });
});

test('while one item is held on an unavailable port, the workflow starts its other due items and resumes its other suspended runs', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 3, 2);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    suspendOnPort(w, w.spawner.run('FAKE-1').runId);
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'port_unavailable' });
    await w.spawner.end('FAKE-2', { status: 'suspended', stopReason: 'interrupted' });
    await dispatcher.tick();
    expect({
      spawned: spawnedKeys(w.spawner),
      resumes: w.spawner.resumes.map(({ runId }) => runId),
      held: heldOf(w, 'FAKE-1')?.until,
      workflow: w.store.snapshot().held,
      items: states(w.store),
    }).toEqual({
      spawned: ['FAKE-1', 'FAKE-2', 'FAKE-3'],
      resumes: [w.spawner.run('FAKE-2').runId],
      held: '2026-10-15T09:01:00.000Z',
      workflow: undefined,
      items: ['FAKE-1 dispatched 1', 'FAKE-2 dispatched 1', 'FAKE-3 dispatched 1'],
    });
  });
});

test('a second item held on an unavailable port holds the workflow until the later of the two holds ends: nothing starts or resumes meanwhile', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 3, 2);
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    suspendOnPort(w, w.spawner.run('FAKE-1').runId);
    w.clock.advance(30_000);
    suspendOnPort(w, w.spawner.run('FAKE-2').runId);
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'port_unavailable' });
    await w.spawner.end('FAKE-2', { status: 'suspended', stopReason: 'port_unavailable' });
    await dispatcher.tick();
    const escalated = {
      workflow: w.store.snapshot().held,
      workflowEvents: eventsOf(w.runs, 'queue:held')
        .filter((event) => event.dedupKey === undefined)
        .map(({ until, run, reason }) => ({ until, run, reason })),
      spawned: spawnedKeys(w.spawner),
    };
    // Past the first item's hold, inside the workflow's.
    w.clock.advance(40_000);
    await dispatcher.tick();
    const inside = { spawned: spawnedKeys(w.spawner), resumes: w.spawner.resumes.length };
    w.clock.advance(21_000);
    await dispatcher.tick();
    expect({
      escalated: { ...escalated, workflow: escalated.workflow?.until },
      inside,
      after: {
        workflow: w.store.snapshot().held,
        released: eventsOf(w.runs, 'queue:released').filter((event) => event.dedupKey === undefined).length,
        resumes: w.spawner.resumes.map(({ runId }) => runId).sort(),
        spawned: spawnedKeys(w.spawner),
      },
      issues: queueEventIssues(queueDir(w.runs, 'a')),
    }).toEqual({
      escalated: {
        workflow: '2026-10-15T09:01:30.000Z',
        workflowEvents: [
          {
            until: '2026-10-15T09:01:30.000Z',
            run: w.spawner.run('FAKE-2').runId,
            reason: `2 runs could not reach a provider: ${PORT_REASON}`,
          },
        ],
        spawned: ['FAKE-1', 'FAKE-2'],
      },
      inside: { spawned: ['FAKE-1', 'FAKE-2'], resumes: 0 },
      after: {
        workflow: undefined,
        released: 1,
        resumes: [w.spawner.run('FAKE-1').runId, w.spawner.run('FAKE-2').runId].sort(),
        spawned: ['FAKE-1', 'FAKE-2'],
      },
      issues: [],
    });
  });
});

test('a fixture run whose push is unavailable once is suspended, resumed by the dispatcher past the back-off, and completes with its item done', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    const prs = join(sail, 'fake', 'prs.json');
    writeFileSync(prs, JSON.stringify({ ...JSON.parse(readFileSync(prs, 'utf8')), unavailable: { push: 1 } }));
    repo.git('add', '.sail');
    repo.git('commit', '-q', '-m', 'definitions');
    const adapters = await fakeAdapters(repo.dir);
    const runs = join(repo.dir, '.sail-runs');
    const clock = manualClock(new Date().toISOString());
    const store = openQueue({ runsDir: runs, workflow: 'ticket-to-pr', label: 'sail', now: clock });
    if ('refused' in store) throw new Error(store.refused);
    store.add((await adapters.ports.ticketSource.listDesignated('sail')).filter((each) => each.ticketKey === 'FAKE-1'));
    const exits: Promise<number | null>[] = [];
    const track = <T extends { exited: Promise<number | null> }>(started: T): T => {
      exits.push(started.exited);
      return started;
    };
    const settled: Settled[] = [];
    const dispatcher = createDispatcher({
      workflow: 'ticket-to-pr',
      label: 'sail',
      maxConcurrentRuns: 1,
      branchPrefix: 'sail/',
      runsDir: runs,
      root: repo.dir,
      store,
      ticketSource: adapters.ports.ticketSource,
      codeHost: adapters.ports.codeHost,
      workspace: adapters.ports.workspace,
      env: repo.env,
      now: clock,
      usageLimitBackoffMs: BACKOFF,
      portUnavailableBackoffMs: PORT_BACKOFF,
      spawn: (options) => track(spawnRun(options)),
      resume: (options) => track(spawnResume(options)),
      isAlive: (pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      },
      onSettled: (each) => settled.push(each),
    });
    const settleProcess = async () => {
      await Promise.all(exits);
    };
    await dispatcher.tick();
    await settleProcess();
    const runId = store.snapshot().items[0]?.runId ?? '';
    await dispatcher.tick();
    const suspended = {
      status: readFileSync(join(runs, runId, 'STATUS'), 'utf8').trim(),
      held: store.snapshot().items[0]?.held?.reason,
      workflow: store.snapshot().held,
    };
    clock.advance(2 * 60_000);
    await dispatcher.tick();
    await settleProcess();
    await dispatcher.tick();
    const events = readEvents(join(runs, runId));
    expect({
      suspended,
      stops: events.filter((event) => event.type === 'run:suspended').map((event) => event.stopReason),
      end: events.findLast((event) => event.type === 'run:end')?.status,
      states: states(store),
      settled: settled.map((each) => each.outcome),
      issues: queueEventIssues(queueDir(runs, 'ticket-to-pr')),
    }).toEqual({
      suspended: {
        status: 'suspended port_unavailable',
        held: expect.stringContaining('publish#1 could not reach'),
        workflow: undefined,
      },
      stops: ['port_unavailable'],
      end: 'completed',
      states: ['FAKE-1 done 1'],
      settled: ['done'],
      issues: [],
    });
  });
}, 120_000);

const NEWER = 'sail FAKE-1: definitions at abc1234 need a newer sail: pull /work/clone';

test('a start refused for definitions that need a newer sail defers its item and holds the dispatch untimed; nothing starts, resumes or parks until the running sail changes, then the item dispatches again', async () => {
  await withTempRepo(async (repo) => {
    let sail = 'sdk-1';
    let heard = 0;
    const w = await world(repo, 2, 2, { claiming: false, sail: () => sail, onHeld: () => heard++ });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    const refused = w.spawner.run('FAKE-1').runId;
    await w.spawner.end('FAKE-1', { refused: NEWER, code: 3 });
    await dispatcher.tick();
    expect(states(w.store)).toEqual(['FAKE-1 queued 0', 'FAKE-2 dispatched 1']);
    expect(heard).toBe(1);
    expect(w.store.snapshot().held).toMatchObject({
      sail: 'sdk-1',
      runId: refused,
      reason: 'definitions at abc1234 need a newer sail: pull /work/clone',
    });
    expect(w.store.snapshot().held).not.toHaveProperty('until');
    expect(eventsOf(w.runs, 'queue:held')).toEqual([
      { run: refused, reason: 'definitions at abc1234 need a newer sail: pull /work/clone' },
    ]);

    for (let tick = 0; tick < 3; tick++) {
      w.clock.advance(FIVE_MINUTES * 12);
      await dispatcher.tick();
    }
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    expect(states(w.store)).toEqual(['FAKE-1 queued 0', 'FAKE-2 dispatched 1']);
    expect(w.settled).toEqual([]);
    expect(eventsOf(w.runs, 'queue:released')).toEqual([]);

    sail = 'sdk-2';
    await dispatcher.tick();
    expect(eventsOf(w.runs, 'queue:released')).toHaveLength(1);
    expect(w.store.snapshot().held).toBeUndefined();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-1']);
    expect(states(w.store)).toEqual(['FAKE-1 dispatched 1', 'FAKE-2 dispatched 1']);
  });
});

test('a fingerprint already changed since the refused spawn releases the hold on the tick after it, and the hold names what stops the watcher pulling', async () => {
  await withTempRepo(async (repo) => {
    let sail = 'sdk-1';
    const w = await world(repo, 1, 1, {
      claiming: false,
      sail: () => sail,
      pullBlocked: () => 'the clone has local changes',
    });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    await w.spawner.end('FAKE-1', { refused: NEWER, code: 3 });
    sail = 'sdk-2';
    await dispatcher.tick();
    expect(w.store.snapshot().held).toMatchObject({
      sail: 'sdk-1',
      reason:
        "definitions at abc1234 need a newer sail: pull /work/clone (the watcher can't: the clone has local changes)",
    });
    await dispatcher.tick();
    expect(w.store.snapshot().held).toBeUndefined();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-1']);
  });
});

test('a start refused with N type errors still fails its attempt and parks after maxAttempts, holding nothing', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1, { claiming: false, sail: () => 'sdk-1' });
    const dispatcher = w.dispatcher();
    const typeErrors = 'sail FAKE-1: 2 type errors in .sail/workflows/a/workflow.ts';
    for (let attempt = 0; attempt < 2; attempt++) {
      await dispatcher.tick();
      await w.spawner.end('FAKE-1', { refused: typeErrors, code: 3 });
      await dispatcher.tick();
      expect(w.store.snapshot().held).toBeUndefined();
      w.clock.advance(FIVE_MINUTES);
    }
    expect(states(w.store)).toEqual(['FAKE-1 parked 2']);
  });
});

test('a dispatcher that settles a refused start an earlier one spawned holds by the sail the start spawned on, so the restarted sail releases it', async () => {
  await withTempRepo(async (repo) => {
    let sail = 'sdk-1';
    const w = await world(repo, 1, 1, { claiming: false, sail: () => sail });
    await w.dispatcher().tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1']);
    sail = 'sdk-2';
    const restarted = w.dispatcher();
    await w.spawner.end('FAKE-1', { refused: NEWER, code: 3 });
    await restarted.tick();
    expect(w.store.snapshot().held).toMatchObject({ sail: 'sdk-1' });
    await restarted.tick();
    expect(w.store.snapshot().held).toBeUndefined();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-1']);
  });
});

const DONE = { type: 'completed', name: 'Done' };

test('a queued ticket whose prerequisite is open is held without a slot or an attempt, says so once across ticks, and the next due item starts', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 3, 3, { claiming: false });
    patchTicket(join(repo.dir, '.sail'), 'FAKE-2', { prerequisites: ['FAKE-1'] });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-3']);
    expect(states(w.store)).toEqual(['FAKE-1 dispatched 1', 'FAKE-2 queued 0', 'FAKE-3 dispatched 1']);
    expect(w.store.snapshot().items[1]?.waitingOn).toEqual(['FAKE-1']);
    w.clock.advance(FIVE_MINUTES);
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-3']);
    expect(eventsOf(w.runs, 'queue:waiting')).toEqual([{ dedupKey: 'ticket:FAKE-2', on: ['FAKE-1'] }]);
    expect(eventsOf(w.runs, 'queue:dropped')).toEqual([]);
    expect(queueEventIssues(queueDir(w.runs, 'a'))).toEqual([]);
  });
});

test.each([
  ['Done', DONE],
  ['Canceled', { type: 'canceled', name: 'Canceled' }],
])(
  'a ticket waiting on a prerequisite starts on the tick after the prerequisite is %s, and waitingOn is cleared',
  async (_, state) => {
    await withTempRepo(async (repo) => {
      const w = await world(repo, 2, 2, { claiming: false });
      const sail = join(repo.dir, '.sail');
      patchTicket(sail, 'FAKE-2', { prerequisites: ['FAKE-1'] });
      const dispatcher = w.dispatcher();
      await dispatcher.tick();
      expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1']);
      expect(w.store.snapshot().items[1]?.waitingOn).toEqual(['FAKE-1']);
      patchTicket(sail, 'FAKE-1', { state });
      w.clock.advance(FIVE_MINUTES);
      await dispatcher.tick();
      expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
      expect(states(w.store)).toEqual(['FAKE-1 dispatched 1', 'FAKE-2 dispatched 1']);
      expect(w.store.snapshot().items[1]?.waitingOn).toBeUndefined();
    });
  },
);

test('a prerequisite the source does not know keeps the ticket waiting, named as unreadable', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 1, 1, { claiming: false });
    patchTicket(join(repo.dir, '.sail'), 'FAKE-1', { prerequisites: ['FAKE-99'] });
    await w.dispatcher().tick();
    expect(spawnedKeys(w.spawner)).toEqual([]);
    expect(eventsOf(w.runs, 'queue:waiting')).toEqual([{ dedupKey: 'ticket:FAKE-1', on: ['FAKE-99 (unreadable)'] }]);
  });
});

test('a forced item waits on an open prerequisite at its first dispatch too, and starts once it is Done', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 2, 2, { claiming: false });
    const sail = join(repo.dir, '.sail');
    patchTicket(sail, 'FAKE-2', { prerequisites: ['FAKE-1'] });
    w.store.drop('ticket:FAKE-2', 'to be added again, forced');
    w.store.add([await w.ticketSource.get('FAKE-2')], { forced: true });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1']);
    expect(eventsOf(w.runs, 'queue:waiting')).toEqual([{ dedupKey: 'ticket:FAKE-2', on: ['FAKE-1'] }]);
    patchTicket(sail, 'FAKE-1', { state: DONE });
    w.clock.advance(FIVE_MINUTES);
    await dispatcher.tick();
    expect(w.spawner.runs.map((run) => [run.ticketKey, run.force])).toEqual([
      ['FAKE-1', false],
      ['FAKE-2', true],
    ]);
  });
});

test('a waiting ticket is read again only once the re-check interval has passed, not on every tick', async () => {
  await withTempRepo(async (repo) => {
    const reads: string[] = [];
    const w = await world(repo, 2, 2, {
      claiming: false,
      source: (own) => ({
        ...own,
        get: (key, ...rest) => {
          reads.push(key);
          return own.get(key, ...rest);
        },
      }),
    });
    patchTicket(join(repo.dir, '.sail'), 'FAKE-2', { prerequisites: ['FAKE-1'] });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    const first = reads.filter((key) => key === 'FAKE-2').length;
    expect(w.store.snapshot().items[1]?.waitingOn).toEqual(['FAKE-1']);
    for (let tick = 0; tick < 5; tick++) {
      w.clock.advance(1000);
      await dispatcher.tick();
    }
    expect(reads.filter((key) => key === 'FAKE-2')).toHaveLength(first);
    w.clock.advance(FIVE_MINUTES);
    await dispatcher.tick();
    expect(reads.filter((key) => key === 'FAKE-2').length).toBeGreaterThan(first);
  });
});

test.each([
  ['its exit code', true],
  ['its message alone, from a dispatcher that did not see it exit', false],
])(
  'a start refused because its ticket waits on a prerequisite, known by %s, goes back to queued with no attempt counted, and waits',
  async (_, sameDispatcher) => {
    await withTempRepo(async (repo) => {
      const w = await world(repo, 1, 1, { claiming: false });
      const spawner = w.dispatcher();
      await spawner.tick();
      // The prerequisite appears between the dispatch's re-check and the run's own read.
      patchTicket(join(repo.dir, '.sail'), 'FAKE-1', { prerequisites: ['FAKE-9'] });
      const dispatcher = sameDispatcher ? spawner : w.dispatcher();
      const waits =
        'sail FAKE-1: the ticket waits on FAKE-9 (unreadable), a prerequisite that is not Done or Canceled. --ignore-prerequisites runs it anyway';
      await w.spawner.end('FAKE-1', { refused: waits, code: 5 });
      await dispatcher.tick();
      expect(states(w.store)).toEqual(['FAKE-1 queued 0']);
      expect(w.store.snapshot().items[0]?.waitingOn).toEqual(['FAKE-9 (unreadable)']);
      expect(w.settled).toEqual([]);
      expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1']);
    });
  },
);

test('a workflow that ignores prerequisites starts a ticket whose prerequisite is open, and nothing says it waits', async () => {
  await withTempRepo(async (repo) => {
    const w = await world(repo, 2, 2, { claiming: false, ignorePrerequisites: true });
    patchTicket(join(repo.dir, '.sail'), 'FAKE-2', { prerequisites: ['FAKE-1'] });
    await w.dispatcher().tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    expect(states(w.store)).toEqual(['FAKE-1 dispatched 1', 'FAKE-2 dispatched 1']);
    expect(w.store.snapshot().items[1]?.waitingOn).toBeUndefined();
    expect(eventsOf(w.runs, 'queue:waiting')).toEqual([]);
  });
});

test('a start refused as waiting after its workflow stopped ignoring prerequisites is held, not started on every tick', async () => {
  await withTempRepo(async (repo) => {
    // The dispatcher read `ignorePrerequisites` when it was made, and the definitions have moved on since.
    const w = await world(repo, 1, 1, { claiming: false, ignorePrerequisites: true });
    patchTicket(join(repo.dir, '.sail'), 'FAKE-1', { prerequisites: ['FAKE-9'] });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1']);
    const waits =
      'sail FAKE-1: the ticket waits on FAKE-9 (unreadable), a prerequisite that is not Done or Canceled. --ignore-prerequisites runs it anyway';
    await w.spawner.end('FAKE-1', { refused: waits, code: 5 });
    await dispatcher.tick();
    expect(states(w.store)).toEqual(['FAKE-1 queued 0']);
    expect(w.store.snapshot().items[0]?.waitingOn).toEqual(['FAKE-9 (unreadable)']);
    w.clock.advance(FIVE_MINUTES);
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1']);
  });
});

/**
 * Two registry entries on one machine: `a`'s dispatcher (entry `alpha`) has run FAKE-1 suspended on the usage limit of
 * `claude-code` until two hours on, and `b`'s (entry `beta`, reaching `keys`) has FAKE-3 queued. Neither has ticked since.
 */
async function twoEntries(repo: TempRepo, keys: string[], aliasKeys?: AliasKeys) {
  const machine = mkdtempSync(join(tmpdir(), 'sail-machine-'));
  const w = await world(repo, 3, 2, { machine: { dir: machine, keys: ['claude-code'], repository: 'alpha' } });
  const a = w.dispatcher();
  await a.tick();
  await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'usage_limit' });
  const run1 = w.spawner.run('FAKE-1').runId;
  const adapter = (use: string) => ({ use, origin: 'builtin' });
  writeFileSync(
    join(w.runs, run1, 'run.json'),
    JSON.stringify({
      adapters: { harness: adapter('claude-code') },
      intake: { name: 'ticket', origin: 'builtin' },
      stages: { spec: { kind: 'agent', origin: 'repo:spec', model: 'claude-opus-5-5' } },
    }),
  );
  const resetsAt = new Date(Date.parse(START) + 2 * 3_600_000).toISOString();
  writeFileSync(
    join(w.runs, run1, 'events.ndjson'),
    `${JSON.stringify({ seq: 1, ts: START, runId: run1, type: 'run:suspended', stopReason: 'usage_limit', key: 'spec#1', resetsAt })}\n`,
  );
  const other = openQueue({ runsDir: w.runs, workflow: 'b', label: 'sail', now: w.clock });
  if ('refused' in other) throw new Error(other.refused);
  other.add([ticket('FAKE-3')]);
  const b = createDispatcher({
    workflow: 'b',
    label: 'sail',
    maxConcurrentRuns: 1,
    branchPrefix: 'sail/',
    runsDir: w.runs,
    root: repo.dir,
    store: other,
    ticketSource: w.ticketSource,
    codeHost: w.adapters.ports.codeHost,
    workspace: w.adapters.ports.workspace,
    env: repo.env,
    now: w.clock,
    usageLimitBackoffMs: BACKOFF,
    portUnavailableBackoffMs: PORT_BACKOFF,
    spawn: w.spawner.spawn,
    resume: w.spawner.resume,
    isAlive: w.spawner.isAlive,
    machineDir: machine,
    harnessKeys: () => keys,
    ...(aliasKeys === undefined ? {} : { aliasKeys: () => targetsOf(aliasKeys) }),
    repository: 'beta',
  });
  const bEvents = (type: string) => queueEvents(queueDir(w.runs, 'b')).filter((event) => event.type === type);
  return { w, a, b, run1, machine, bEvents, cleanup: () => rmSync(machine, { recursive: true, force: true }) };
}

test("a usage limit in one registry entry holds another's dispatch on the same harness key", async () => {
  await withTempRepo(async (repo) => {
    const t = await twoEntries(repo, ['claude-code']);
    await t.a.tick();
    await t.b.tick();
    await t.b.tick();
    expect(spawnedKeys(t.w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    expect(t.bEvents('queue:held').map((event) => event.run)).toEqual([t.run1]);
    expect(t.bEvents('queue:held')[0]?.reason).toBe(
      'claude-code hit the usage limit in alpha: spec#1 hit the usage limit',
    );
    t.cleanup();
  });
});

test('a hold on the first key of an alias whose backup key is free holds nothing, and holds on both keys hold until the earlier one ends', async () => {
  await withTempRepo(async (repo) => {
    const free = await twoEntries(repo, ['claude-code', 'fake:second'], [['claude-code', 'fake:second']]);
    await free.a.tick();
    await free.b.tick();
    expect(spawnedKeys(free.w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-3']);
    expect(free.bEvents('queue:held')).toEqual([]);
    free.cleanup();
  });
  await withTempRepo(async (repo) => {
    const t = await twoEntries(repo, ['claude-code', 'fake:second'], [['claude-code', 'fake:second']]);
    const soon = new Date(Date.parse(START) + 30 * 60_000).toISOString();
    writeHold(t.machine, 'fake:second', { until: soon, reason: 'x', runId: 'run-x', repository: 'gamma' }, t.w.clock());
    await t.a.tick();
    await t.b.tick();
    expect(spawnedKeys(t.w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    expect(t.bEvents('queue:held').map((event) => event.until)).toEqual([soon]);
    t.w.clock.advance(31 * 60_000);
    await t.b.tick();
    expect(spawnedKeys(t.w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-3']);
    t.cleanup();
  });
});

test('a hold its own still-running run wrote holds the dispatch when one of its aliases has no free key (review R3)', async () => {
  await withTempRepo(async (repo) => {
    const machine = mkdtempSync(join(tmpdir(), 'sail-machine-'));
    const w = await world(repo, 3, 2, {
      machine: {
        dir: machine,
        keys: ['fake', 'fake:second'],
        repository: 'alpha',
        aliasKeys: [['fake'], ['fake', 'fake:second']],
      },
    });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    // FAKE-1's run hit the limit on its first model, held the key, and goes on running on its backup.
    const run1 = w.spawner.run('FAKE-1').runId;
    mkdirSync(join(w.runs, run1), { recursive: true });
    writeStatus(join(w.runs, run1), 'running');
    const until = new Date(Date.parse(START) + 3_600_000).toISOString();
    writeHold(
      machine,
      'fake',
      { until, reason: 'fake hit the usage limit', runId: run1, repository: 'alpha' },
      w.clock(),
    );
    await w.spawner.end('FAKE-2');
    await dispatcher.tick();
    expect(spawnedKeys(w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    expect(eventsOf(w.runs, 'queue:held').map((event) => event.until)).toEqual([until]);
    rmSync(machine, { recursive: true, force: true });
  });
});

test('a release of another key of the limited alias ends the hold and resumes its run (review R4)', async () => {
  await withTempRepo(async (repo) => {
    const machine = mkdtempSync(join(tmpdir(), 'sail-machine-'));
    const aliasKeys = [['fake', 'fake:second']];
    const w = await world(repo, 3, 2, {
      machine: { dir: machine, keys: ['fake', 'fake:second'], repository: 'alpha', aliasKeys },
    });
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'usage_limit' });
    const run1 = w.spawner.run('FAKE-1').runId;
    const later = new Date(Date.parse(START) + 2 * 3_600_000).toISOString();
    const sooner = new Date(Date.parse(START) + 3_600_000).toISOString();
    const hold = { reason: 'x', runId: run1, repository: 'alpha' };
    writeHold(machine, 'fake', { ...hold, until: later }, w.clock());
    writeHold(machine, 'fake:second', { ...hold, until: sooner }, w.clock());
    const event = {
      seq: 1,
      ts: START,
      runId: run1,
      type: 'run:suspended',
      stopReason: 'usage_limit',
      key: 'spec#1',
      resetsAt: sooner,
      harnessKey: 'fake:second',
      harnessKeys: ['fake', 'fake:second'],
    };
    writeFileSync(join(w.runs, run1, 'events.ndjson'), `${JSON.stringify(event)}\n`);
    await dispatcher.tick();
    expect(w.store.snapshot().held?.harnessKey).toBe('fake:second');
    w.clock.advance(60_000);
    releaseHold(machine, 'fake', w.clock());
    await dispatcher.tick();
    expect(w.spawner.resumes.map((each) => each.runId)).toEqual([run1]);
    rmSync(machine, { recursive: true, force: true });
  });
});

test('a workflow on another harness key keeps dispatching', async () => {
  await withTempRepo(async (repo) => {
    const t = await twoEntries(repo, ['pi:openai-codex']);
    await t.a.tick();
    await t.b.tick();
    expect(spawnedKeys(t.w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-3']);
    expect(t.bEvents('queue:held')).toEqual([]);
    t.cleanup();
  });
});

test('the hold ends at its reset', async () => {
  await withTempRepo(async (repo) => {
    const t = await twoEntries(repo, ['claude-code']);
    await t.a.tick();
    await t.b.tick();
    expect(spawnedKeys(t.w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    t.w.clock.advance(3 * 3_600_000);
    await t.b.tick();
    expect(t.bEvents('queue:released').length).toBe(1);
    expect(spawnedKeys(t.w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-3']);
    t.cleanup();
  });
});

test('a release resumes the held runs in both entries on the next tick, and the hold is not put back', async () => {
  await withTempRepo(async (repo) => {
    const t = await twoEntries(repo, ['claude-code']);
    await t.a.tick();
    await t.b.tick();
    expect(t.w.spawner.resumes).toEqual([]);
    expect(readHold(t.machine, 'claude-code')).toBeDefined();
    t.w.clock.advance(60_000);
    expect(releaseHold(t.machine, 'claude-code', t.w.clock())).toBe(true);
    await t.a.tick();
    await t.b.tick();
    expect(t.w.spawner.resumes.length).toBe(1);
    expect(t.bEvents('queue:released').length).toBe(1);
    expect(spawnedKeys(t.w.spawner)).toEqual(['FAKE-1', 'FAKE-2', 'FAKE-3']);
    await t.a.tick();
    await t.b.tick();
    expect(readHold(t.machine, 'claude-code')).toBeUndefined();
    expect(t.bEvents('queue:held').length).toBe(1);
    t.cleanup();
  });
});

test('a release of another key the workflow reaches leaves its hold on the limited key as it is (review R3)', async () => {
  await withTempRepo(async (repo) => {
    const t = await twoEntries(repo, ['claude-code', 'pi:openai-codex']);
    await t.a.tick();
    await t.b.tick();
    t.w.clock.advance(60_000);
    expect(releaseHold(t.machine, 'pi:openai-codex', t.w.clock())).toBe(false);
    await t.b.tick();
    expect(t.bEvents('queue:released')).toEqual([]);
    expect(t.bEvents('queue:held').length).toBe(1);
    expect(spawnedKeys(t.w.spawner)).toEqual(['FAKE-1', 'FAKE-2']);
    t.cleanup();
  });
});

// A scheduled workflow's tick item (ADW-601): no ticket to re-check, only its branch, under the cap like any item.
const TICK_DUE = '2026-10-15T08:30:00.000Z';

/** A dispatcher of workflow `sweep` at `cap`, and its queue holding the tick due at `TICK_DUE`. */
async function tickWorld(repo: TempRepo, cap: number) {
  writeStub(repo.dir);
  const adapters = await fakeAdapters(repo.dir);
  const runs = join(repo.dir, '.sail-runs');
  const clock = manualClock(START);
  const store = openQueue({ runsDir: runs, workflow: 'sweep', label: '', now: clock });
  if ('refused' in store) throw new Error(store.refused);
  store.addTick(TICK_DUE);
  const spawner = fakeSpawner(runs);
  const settled: Settled[] = [];
  const dispatcher = createDispatcher({
    workflow: 'sweep',
    label: '',
    maxConcurrentRuns: cap,
    branchPrefix: 'sail/',
    runsDir: runs,
    root: repo.dir,
    store,
    ticketSource: adapters.ports.ticketSource,
    codeHost: adapters.ports.codeHost,
    workspace: adapters.ports.workspace,
    env: repo.env,
    now: clock,
    usageLimitBackoffMs: BACKOFF,
    portUnavailableBackoffMs: PORT_BACKOFF,
    spawn: spawner.spawn,
    resume: spawner.resume,
    isAlive: spawner.isAlive,
    onSettled: (each) => settled.push(each),
    onError: () => undefined,
  });
  return { runs, clock, store, adapters, spawner, settled, dispatcher };
}

test('a tick item is dispatched under a tick-<workflow> run id with its due time, and settles done when its run completes', async () => {
  await withTempRepo(async (repo) => {
    const w = await tickWorld(repo, 1);
    await w.dispatcher.tick();
    const [spawned] = w.spawner.runs;
    expect(spawned).toMatchObject({ workflow: 'sweep', tick: { dueAt: TICK_DUE } });
    expect(spawned?.runId).toMatch(/^tick-sweep-[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(spawned?.ticketKey).toBeUndefined();
    expect(w.store.snapshot().items.map((item) => [item.state, item.attempts])).toEqual([['dispatched', 1]]);
    await w.spawner.end('tick');
    await w.dispatcher.inFlight();
    await w.dispatcher.tick();
    expect(w.store.snapshot().items.map((item) => item.state)).toEqual(['done']);
    expect(w.settled).toEqual([
      expect.objectContaining({
        dedupKey: `tick:sweep@${TICK_DUE}`,
        tick: { workflow: 'sweep', dueAt: TICK_DUE },
        outcome: 'done',
      }),
    ]);
    expect(queueEventIssues(queueDir(w.runs, 'sweep'))).toEqual([]);
  });
});

test('a tick item waits while its branch is leased, using no attempt, and starts once the lease is gone', async () => {
  await withTempRepo(async (repo) => {
    const w = await tickWorld(repo, 1);
    const { workspace } = w.adapters.ports;
    const { url } = await workspace.repository();
    const branch = `sail/tick-sweep-20261015T083000Z`;
    const runDir = join(w.runs, 'tick-sweep-HOLDER');
    mkdirSync(runDir, { recursive: true });
    const leased = await workspace.lease(url, branch, { runId: 'tick-sweep-HOLDER', runDir, pid: process.pid });
    expect(leased.leased).toBe(true);
    await w.dispatcher.tick();
    expect([w.spawner.runs.length, w.store.snapshot().items[0]?.attempts]).toEqual([0, 0]);
    expect(queueEvents(queueDir(w.runs, 'sweep')).map((event) => event.type)).toContain('queue:skipped_leased');
    await workspace.releaseLease(url, branch, 'tick-sweep-HOLDER');
    await w.dispatcher.tick();
    expect(w.spawner.runs).toHaveLength(1);
  });
});

test('a tick item that failed is retried as the same tick, and parked once it has failed its last attempt', async () => {
  await withTempRepo(async (repo) => {
    const w = await tickWorld(repo, 1);
    for (const round of [1, 2]) {
      w.clock.advance(60 * 60_000);
      await w.dispatcher.tick();
      expect(w.spawner.runs).toHaveLength(round);
      await w.spawner.end('tick', { refused: 'boom' });
      await w.dispatcher.inFlight();
      await w.dispatcher.tick();
    }
    expect(w.store.snapshot().items.map((item) => [item.state, item.attempts])).toEqual([['parked', 2]]);
    expect(w.spawner.runs.map((run) => run.tick?.dueAt)).toEqual([TICK_DUE, TICK_DUE]);
  });
});

test('a hold on one model key holds a workflow whose alias is that model, and not one whose alias is another model of the harness; a hold on the harness key holds both', async () => {
  const modelA = { key: 'fake', model: 'model-a' };
  const modelB = { key: 'fake', model: 'model-b' };
  const hold = { reason: 'x', runId: 'run-x', repository: 'gamma' };
  const until = new Date(Date.parse(START) + 3_600_000).toISOString();
  const run = async (alias: HoldTarget, held: 'fake:model-a' | 'fake') =>
    withTempRepo(async (repo) => {
      const machine = mkdtempSync(join(tmpdir(), 'sail-machine-'));
      const w = await world(repo, 1, 1, {
        machine: { dir: machine, keys: ['fake'], repository: 'alpha', aliasKeys: [[alias]] },
      });
      writeHold(machine, held, { ...hold, until, ...(held === 'fake' ? {} : { model: 'model-a' }) }, w.clock());
      await w.dispatcher().tick();
      const result = { spawned: spawnedKeys(w.spawner), held: eventsOf(w.runs, 'queue:held').length };
      rmSync(machine, { recursive: true, force: true });
      return result;
    });
  expect({
    otherModel: await run(modelB, 'fake:model-a'),
    sameModel: await run(modelA, 'fake:model-a'),
    harness: await run(modelB, 'fake'),
  }).toEqual({
    otherModel: { spawned: ['FAKE-1'], held: 0 },
    sameModel: { spawned: [], held: 1 },
    harness: { spawned: [], held: 1 },
  });
});

test("the dispatch's mirrored hold on a model key records the model, so a release of the harness key releases it (review R3)", async () => {
  await withTempRepo(async (repo) => {
    const machine = mkdtempSync(join(tmpdir(), 'sail-machine-'));
    const alias = [{ key: 'fake', model: 'model-a' }];
    const w = await world(repo, 1, 1, {
      machine: { dir: machine, keys: ['fake'], repository: 'alpha', aliasKeys: [alias] },
    });
    const until = new Date(Date.parse(START) + 3_600_000).toISOString();
    const dispatcher = w.dispatcher();
    await dispatcher.tick();
    await w.spawner.end('FAKE-1', { status: 'suspended', stopReason: 'usage_limit' });
    const run1 = w.spawner.run('FAKE-1').runId;
    const event = {
      seq: 1,
      ts: START,
      runId: run1,
      type: 'run:suspended',
      stopReason: 'usage_limit',
      key: 'spec#1',
      resetsAt: until,
      harnessKey: 'fake:model-a',
      harnessKeys: ['fake:model-a', 'fake'],
      model: 'model-a',
    };
    writeFileSync(join(w.runs, run1, 'events.ndjson'), `${JSON.stringify(event)}\n`);
    await dispatcher.tick();
    expect({ model: readHold(machine, 'fake:model-a')?.model, spawned: spawnedKeys(w.spawner) }).toEqual({
      model: 'model-a',
      spawned: ['FAKE-1'],
    });
    w.clock.advance(1000);
    releaseHold(machine, 'fake', w.clock());
    expect(readHold(machine, 'fake:model-a')).toBeUndefined();
    rmSync(machine, { recursive: true, force: true });
  });
});
