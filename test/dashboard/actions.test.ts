// What a run offers its viewer: Resume, Restart, Stop and Clean, enabled or why not, over copies of the dashboard's recorded runs.
// alpha holds the golden run and FAKE-2 (failed, its implement call in error); beta holds FAKE-3 (suspended on its
// budget, its queue item dispatched) and FAKE-4 (a completed group).
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { takeLease } from '../../src/adapters/leases';
import { runActions } from '../../src/dashboard/actions';
import { readEntry } from '../../src/watch/registry';
import {
  appendEvent,
  betaWatcher,
  entryOf,
  FAKE_2_ID,
  FAKE_3_ID,
  fakeClonePorts,
  GOLDEN_RUN_ID,
  type Machine,
  queueDirOf,
  seedFixtures,
} from '../helpers/dashboard';
import { FAKE_4_ID } from '../helpers/review-fixture';

let m: Machine;
let leasesDir: string;
beforeEach(() => {
  m = seedFixtures();
  leasesDir = join(m.root, 'leases');
  mkdirSync(leasesDir);
});
afterEach(() => m.remove());

const ARCHIVE = /\/failed-runs\/\d{4}-\d{2}-\d{2}\/FAKE-2-01M36VAD801GH3GKJTE239SCP8$/;
const alpha = () => entryOf(m.alpha);
const beta = () => entryOf(m.beta);
const runDir = (clone: 'alpha' | 'beta', runId: string) => join(m[clone].clone, '.sail-runs', runId);
const actions = (clone: 'alpha' | 'beta', runId: string, ports = fakeClonePorts(leasesDir)) =>
  runActions(clone === 'alpha' ? alpha() : beta(), runId, { leasesDir, ports, env: { SAIL_HOME: m.sailHome } });
const setStatus = (dir: string, status: string) => writeFileSync(join(dir, 'STATUS'), `${status}\n`);
const change = (file: string, from: string, to: string) => {
  const text = readFileSync(file, 'utf8');
  expect(text).toContain(from);
  writeFileSync(file, text.replace(from, to));
};
const queueFile = () => join(queueDirOf(m), 'queue.json');
const FAKE_2_BRANCH = 'sail/FAKE-2-print-the-version-with-version';
const FAKE_3_BRANCH = 'sail/FAKE-3-escape-b-this-b-that';

/** FAKE-3's queue item, as the watcher left it: settled, so nothing holds the run. */
const settleQueue = () => change(queueFile(), '"state": "dispatched"', '"state": "done"');

test('a budget-suspended run offers Resume with what it spent, its budget and the dollars it must raise', async () => {
  settleQueue();
  expect(await actions('beta', FAKE_3_ID)).toEqual({
    resume: { enabled: true, spentUsd: 1.0625, budget: { maxUsd: 1, maxMinutes: 90 }, raise: 'usd' },
    stop: { enabled: true },
  });
});

test('a run suspended over its minutes names the minutes it used and asks for minutes', async () => {
  settleQueue();
  appendEvent(runDir('beta', FAKE_3_ID), 'run:suspended', {
    stopReason: 'budget_exceeded',
    budget: 'minutes',
    limit: 90,
    used: 91.5,
  });
  expect((await actions('beta', FAKE_3_ID)).resume).toEqual({
    enabled: true,
    spentUsd: 1.0625,
    spentMinutes: 91.5,
    budget: { maxUsd: 1, maxMinutes: 90 },
    raise: 'minutes',
  });
});

test('a raised budget is the one Resume shows, and a run under its dollars is asked for minutes', async () => {
  settleQueue();
  appendEvent(runDir('beta', FAKE_3_ID), 'budget:raised', { usd: 5, budget: { maxUsd: 6, maxMinutes: 90 } });
  expect((await actions('beta', FAKE_3_ID)).resume).toEqual({
    enabled: true,
    spentUsd: 1.0625,
    budget: { maxUsd: 6, maxMinutes: 90 },
    raise: 'minutes',
  });
});

test('a run suspended for another reason offers Resume with no raise', async () => {
  settleQueue();
  setStatus(runDir('beta', FAKE_3_ID), 'suspended until');
  expect((await actions('beta', FAKE_3_ID)).resume).toEqual({
    enabled: true,
    spentUsd: 1.0625,
    budget: { maxUsd: 1, maxMinutes: 90 },
  });
});

test('a failed ticket run offers Restart with its stages in the order they ran, and the stage it failed in as default', async () => {
  expect(await actions('alpha', FAKE_2_ID)).toEqual({
    restart: {
      enabled: true,
      stages: [
        { stage: 'spec', runsAgain: 'spec#1 and everything after it' },
        { stage: 'implement', runsAgain: 'implement#1 and everything after it, in loop fix from iteration 1' },
      ],
      stage: 'implement',
      budget: { maxUsd: 25, maxMinutes: 90 },
    },
    clean: { enabled: true, removes: ['run ref'], archive: expect.stringMatching(ARCHIVE), ticketKey: 'FAKE-2' },
  });
});

test('a completed run offers Restart with its stages, the last journaled call as its default, and nothing else', async () => {
  // The default is the stage of the call that ended `failed` (the golden run's tests), else the last journaled call's.
  for (const [clone, id, stage] of [
    ['beta', FAKE_4_ID, 'style'],
    ['alpha', GOLDEN_RUN_ID, 'tests'],
  ] as const) {
    const offers = await actions(clone, id);
    expect(Object.keys(offers)).toEqual(['restart']);
    expect(offers.restart?.enabled).toBe(true);
    expect(offers.restart?.stages.length).toBeGreaterThan(0);
    expect(offers.restart?.stage).toBe(stage);
  }
});

const FAKE_2_BUDGET = { maxUsd: 25, maxMinutes: 90 };

test('a running run a live process holds offers both, disabled, saying it is running', async () => {
  setStatus(runDir('alpha', FAKE_2_ID), 'running');
  takeLease(leasesDir, 'fake://origin', FAKE_2_BRANCH, {
    runId: FAKE_2_ID,
    runDir: runDir('alpha', FAKE_2_ID),
    pid: process.pid,
  });
  const why = `run ${FAKE_2_ID} is running`;
  expect(await actions('alpha', FAKE_2_ID)).toEqual({
    resume: { enabled: false, why, spentUsd: 0.3625, budget: FAKE_2_BUDGET },
    restart: { enabled: false, why, stages: [], budget: FAKE_2_BUDGET },
    stop: { enabled: true },
    suspend: { enabled: true },
  });
});

test('a running run no live process holds offers Resume', async () => {
  setStatus(runDir('alpha', FAKE_2_ID), 'running');
  expect(await actions('alpha', FAKE_2_ID)).toEqual({
    resume: { enabled: true, spentUsd: 0.3625, budget: FAKE_2_BUDGET },
    stop: { enabled: true },
    suspend: {
      enabled: false,
      why: `run ${FAKE_2_ID} reads running, but no live process holds it: sail resume ${FAKE_2_ID} takes it`,
    },
  });
});

test('a running run whose lease names a dead process offers Resume', async () => {
  setStatus(runDir('alpha', FAKE_2_ID), 'running');
  const dead = Bun.spawnSync(['true']).pid;
  takeLease(leasesDir, 'fake://origin', FAKE_2_BRANCH, {
    runId: FAKE_2_ID,
    runDir: runDir('alpha', FAKE_2_ID),
    pid: dead,
  });
  expect(await actions('alpha', FAKE_2_ID)).toEqual({
    resume: { enabled: true, spentUsd: 0.3625, budget: FAKE_2_BUDGET },
    stop: { enabled: true },
    suspend: {
      enabled: false,
      why: `run ${FAKE_2_ID} reads running, but no live process holds it: sail resume ${FAKE_2_ID} takes it`,
    },
  });
});

test('a running run no live process holds, whose branch another run leases, offers Resume disabled naming that run', async () => {
  setStatus(runDir('alpha', FAKE_2_ID), 'running');
  takeLease(leasesDir, 'fake://origin', FAKE_2_BRANCH, {
    runId: 'FAKE-9-01HZX3Y4Z5A6B7C8D9E0F1G2H3',
    runDir: m.root,
    pid: process.pid,
  });
  expect((await actions('alpha', FAKE_2_ID)).resume).toMatchObject({
    enabled: false,
    why: `branch ${FAKE_2_BRANCH} is leased by run FAKE-9-01HZX3Y4Z5A6B7C8D9E0F1G2H3`,
  });
});

test('a suspended run that crashed offers Resume', async () => {
  settleQueue();
  setStatus(runDir('beta', FAKE_3_ID), 'suspended crashed');
  expect((await actions('beta', FAKE_3_ID)).resume).toEqual({
    enabled: true,
    spentUsd: 1.0625,
    budget: { maxUsd: 1, maxMinutes: 90 },
  });
});

test('a run whose branch another run holds offers its action disabled, naming that run', async () => {
  const held = takeLease(leasesDir, 'fake://origin', FAKE_3_BRANCH, {
    runId: 'FAKE-9-01HZX3Y4Z5A6B7C8D9E0F1G2H3',
    runDir: m.root,
    pid: process.pid,
  });
  expect(held.leased).toBe(true);
  settleQueue();
  expect((await actions('beta', FAKE_3_ID)).resume).toMatchObject({
    enabled: false,
    why: `branch ${FAKE_3_BRANCH} is leased by run FAKE-9-01HZX3Y4Z5A6B7C8D9E0F1G2H3`,
  });
});

test('a lease the run holds itself leaves its Resume enabled', async () => {
  takeLease(leasesDir, 'fake://origin', FAKE_3_BRANCH, {
    runId: FAKE_3_ID,
    runDir: runDir('beta', FAKE_3_ID),
    pid: process.pid,
  });
  settleQueue();
  expect((await actions('beta', FAKE_3_ID)).resume?.enabled).toBe(true);
});

test('a failed run whose branch another run holds offers Restart disabled, naming that run, with its stages kept', async () => {
  takeLease(leasesDir, 'fake://origin', 'sail/FAKE-2-print-the-version-with-version', {
    runId: 'FAKE-9-01HZX3Y4Z5A6B7C8D9E0F1G2H3',
    runDir: m.root,
    pid: process.pid,
  });
  const { restart } = await actions('alpha', FAKE_2_ID);
  expect([restart?.enabled, restart?.why, restart?.stages.map((each) => each.stage)]).toEqual([
    false,
    'branch sail/FAKE-2-print-the-version-with-version is leased by run FAKE-9-01HZX3Y4Z5A6B7C8D9E0F1G2H3',
    ['spec', 'implement'],
  ]);
});

test('a dispatched queue item naming the run disables Resume, saying the watcher has it', async () => {
  expect((await actions('beta', FAKE_3_ID)).resume).toMatchObject({
    enabled: false,
    why: "ticket-to-pr's watcher has this run: ticket:FAKE-3 is dispatched",
  });
});

test('a failed queue item with a retry time disables Resume, and one without it does not', async () => {
  change(queueFile(), '"state": "dispatched"', '"state": "failed",\n      "retryAt": "2026-09-24T12:00:00.000Z"');
  const waiting = (await actions('beta', FAKE_3_ID)).resume;
  change(queueFile(), ',\n      "retryAt": "2026-09-24T12:00:00.000Z"', '');
  const parked = (await actions('beta', FAKE_3_ID)).resume;
  expect([waiting?.enabled, waiting?.why, parked?.enabled]).toEqual([
    false,
    "ticket-to-pr's watcher will run ticket:FAKE-3 again at 2026-09-24T12:00:00.000Z",
    true,
  ]);
});

test('a pull-request run offers Restart disabled, in the seeded run refusal words', async () => {
  change(
    join(runDir('alpha', FAKE_2_ID), 'run.json'),
    '"kind": "ticket",\n    "ticketKey": "FAKE-2",\n    "via": "cli",',
    '"kind": "pr",\n    "number": 7,\n    "headSha": "4203211311dad98c507528d05a25fff53b821b31",\n    "via": "cli",',
  );
  expect((await actions('alpha', FAKE_2_ID)).restart).toEqual({
    enabled: false,
    why: `a seeded run starts from a ticket run: run ${FAKE_2_ID} started from pull request #7`,
    stages: [],
    budget: { maxUsd: 25, maxMinutes: 90 },
  });
});

test('a tick run offers Restart disabled, saying it started from a tick', async () => {
  change(
    join(runDir('alpha', FAKE_2_ID), 'run.json'),
    '"kind": "ticket",\n    "ticketKey": "FAKE-2",\n    "via": "cli",',
    '"kind": "tick",\n    "workflow": "sweep",\n    "dueAt": "2026-09-24T08:30:00.000Z",\n    "via": "cli",',
  );
  expect((await actions('alpha', FAKE_2_ID)).restart).toEqual({
    enabled: false,
    why: `a seeded run starts from a ticket run: run ${FAKE_2_ID} started from a tick of sweep`,
    stages: [],
    budget: { maxUsd: 25, maxMinutes: 90 },
  });
});

test('a run with no branch offers Restart disabled, saying it started before workspaces', async () => {
  change(join(runDir('alpha', FAKE_2_ID), 'run.json'), '"branch": "sail/FAKE-2-print-the-version-with-version",', '');
  expect((await actions('alpha', FAKE_2_ID)).restart?.why).toBe(
    `run ${FAKE_2_ID} started before runs had workspaces: it can't seed a run`,
  );
});

test('a run whose intake failed offers Restart disabled, saying there is nothing to reuse', async () => {
  change(join(runDir('alpha', FAKE_2_ID), 'journal.ndjson'), '"outcome":"passed"', '"outcome":"error"');
  expect((await actions('alpha', FAKE_2_ID)).restart?.why).toBe(
    `run ${FAKE_2_ID}'s intake didn't pass: there is nothing to reuse`,
  );
});

test('a failed run that ran no stage past its intake offers Restart disabled', async () => {
  const journal = join(runDir('alpha', FAKE_2_ID), 'journal.ndjson');
  writeFileSync(journal, `${readFileSync(journal, 'utf8').split('\n')[0]}\n`);
  expect((await actions('alpha', FAKE_2_ID)).restart).toMatchObject({
    enabled: false,
    why: `run ${FAKE_2_ID} ran no stage a seeded run can start from`,
    stages: [],
  });
});

test("a failed run's group names its calls together, and the stages come in the order they first ran", async () => {
  setStatus(runDir('beta', FAKE_4_ID), 'failed stage_error');
  const group = 'style#1, architecture#1, side-effects#1, performance#1, security#1, coverage#1';
  const { restart } = await actions('beta', FAKE_4_ID);
  expect([restart?.stages.map((each) => each.stage), restart?.stages[0]?.runsAgain, restart?.stage]).toEqual([
    ['coverage', 'security', 'performance', 'side-effects', 'architecture', 'style'],
    `the group ${group} and everything after it`,
    'style',
  ]);
});

test('a failed run names the loop a stage ran in and the steps of a multi-step stage, and defaults to the failed call', async () => {
  setStatus(runDir('alpha', GOLDEN_RUN_ID), 'failed workflow_failed');
  const { restart } = await actions('alpha', GOLDEN_RUN_ID);
  expect(restart?.stages).toEqual([
    { stage: 'spec', runsAgain: 'spec#1 and everything after it' },
    { stage: 'implement', runsAgain: 'implement#1 and everything after it, in loop fix from iteration 1' },
    { stage: 'tests', runsAgain: 'tests#1 and everything after it, in loop fix from iteration 1' },
    { stage: 'self-review', runsAgain: 'self-review#1 and everything after it, in loop fix from iteration 2' },
    { stage: 'publish', runsAgain: 'publish#1, every step of it, and everything after it' },
  ]);
  expect(restart?.stage).toBe('tests');
});

test('a run that is no run of the repository offers nothing, saying so', async () => {
  expect(await actions('alpha', 'FAKE-0-NOPE')).toEqual({ why: "no run 'FAKE-0-NOPE' in alpha" });
});

test('a run whose STATUS is gone offers nothing, saying it can not be read', async () => {
  rmSync(join(runDir('alpha', FAKE_2_ID), 'STATUS'));
  expect((await actions('alpha', FAKE_2_ID)).why).toStartWith(`run ${FAKE_2_ID} can't be read: `);
});

test('a suspended run offers Stop beside Resume, and a running run offers Stop with Resume and Restart disabled', async () => {
  settleQueue();
  expect((await actions('beta', FAKE_3_ID)).stop).toEqual({ enabled: true });
  setStatus(runDir('beta', FAKE_3_ID), 'running');
  takeLease(leasesDir, 'fake://origin', FAKE_3_BRANCH, {
    runId: FAKE_3_ID,
    runDir: runDir('beta', FAKE_3_ID),
    pid: process.pid,
  });
  expect((await actions('beta', FAKE_3_ID)).stop).toEqual({ enabled: true });
});

test('Stop stays enabled while a watcher has the run, since sail stop stops a dispatched run', async () => {
  expect((await actions('beta', FAKE_3_ID)).stop).toEqual({ enabled: true });
});

test('only a running run offers suspend: not a suspended, failed, completed or starting one', async () => {
  const startingId = 'FAKE-5-01M3BWNZM08Q4T6V2XRJ5KWD9Z';
  change(queueFile(), '"runId": "FAKE-3-01M39H4ZW0S46MV303CFX3T4PY"', `"runId": "${startingId}"`);
  expect(await actions('beta', startingId)).not.toHaveProperty('suspend');
  expect(await actions('beta', FAKE_3_ID)).not.toHaveProperty('suspend');
  expect(await actions('alpha', FAKE_2_ID)).not.toHaveProperty('suspend');
  expect(await actions('beta', FAKE_4_ID)).not.toHaveProperty('suspend');
});

test('a running run whose process has died offers suspend disabled, saying so', async () => {
  const dir = runDir('alpha', FAKE_2_ID);
  setStatus(dir, 'running');
  expect((await actions('alpha', FAKE_2_ID)).suspend).toEqual({
    enabled: false,
    why: `run ${FAKE_2_ID} reads running, but no live process holds it: sail resume ${FAKE_2_ID} takes it`,
  });
  const dead = Bun.spawnSync(['true']).pid;
  takeLease(leasesDir, 'fake://origin', FAKE_2_BRANCH, { runId: FAKE_2_ID, runDir: dir, pid: dead });
  expect((await actions('alpha', FAKE_2_ID)).suspend?.enabled).toBe(false);
  expect((await actions('alpha', FAKE_2_ID)).stop).toEqual({ enabled: true });
});

test('a completed or a failed run offers no Stop', async () => {
  expect((await actions('beta', FAKE_4_ID)).stop).toBeUndefined();
  expect((await actions('alpha', FAKE_2_ID)).stop).toBeUndefined();
});

test('a dispatched run that is still starting, with no run.json yet, offers Stop', async () => {
  const startingId = 'FAKE-5-01M3BWNZM08Q4T6V2XRJ5KWD9Z';
  change(queueFile(), '"runId": "FAKE-3-01M39H4ZW0S46MV303CFX3T4PY"', `"runId": "${startingId}"`);
  expect(await actions('beta', startingId)).toEqual({ stop: { enabled: true } });
});

test('a failed run offers Clean with what it removes and where its directory goes, beside Restart', async () => {
  const offers = await actions(
    'alpha',
    FAKE_2_ID,
    fakeClonePorts(leasesDir, { branches: { local: true, remote: true } }),
  );
  expect(offers.restart?.enabled).toBe(true);
  expect(offers.clean).toEqual({
    enabled: true,
    removes: [`branch ${FAKE_2_BRANCH}`, 'remote branch', 'run ref'],
    archive: expect.stringMatching(ARCHIVE),
    ticketKey: 'FAKE-2',
  });
  expect(offers.clean?.archive?.startsWith(m.sailHome)).toBe(true);
});

test("Clean is disabled for an open pull request, in sail clean's words", async () => {
  const open = { number: 9, url: 'https://example.test/pull/9' };
  const ports = fakeClonePorts(leasesDir, {
    branches: { local: true, remote: true },
    codeHost: { pullRequestFrom: async () => open as never },
  });
  expect((await actions('alpha', FAKE_2_ID, ports)).clean).toEqual({
    enabled: false,
    removes: [],
    ticketKey: 'FAKE-2',
    why: `run ${FAKE_2_ID}: its branch ${FAKE_2_BRANCH} has an open pull request, #9 (https://example.test/pull/9): close it first`,
  });
});

/** FAKE-3's run failed, still named by its queue item of ticket-to-pr, which beta's watcher watches when `watched`. */
function failedNamed(watched: boolean) {
  writeFileSync(join(runDir('beta', FAKE_3_ID), 'STATUS'), 'failed workflow_failed\n');
  if (watched) betaWatcher(m, { pid: process.pid, sailDir: m.beta.sailDir });
  const found = readEntry(m.registryDir, 'beta');
  if (found === undefined) throw new Error('no beta entry');
  return runActions(found, FAKE_3_ID, { leasesDir, ports: fakeClonePorts(leasesDir), env: { SAIL_HOME: m.sailHome } });
}

test('Clean for a run a queue item names carries the item, and is enabled while a watcher of its workflow runs here', async () => {
  const { clean } = await failedNamed(true);
  expect(clean).toEqual({
    enabled: true,
    removes: expect.any(Array),
    archive: expect.stringMatching(/\/failed-runs\//),
    item: { workflow: 'ticket-to-pr', dedupKey: 'ticket:FAKE-3', state: 'dispatched' },
    ticketKey: 'FAKE-3',
  });
});

test("Clean for a run a queue item names is disabled with no live watcher, in sail clean's words", async () => {
  const { clean } = await failedNamed(false);
  expect(clean).toEqual({
    enabled: false,
    removes: [],
    why: `run ${FAKE_3_ID}: no watcher is running for 'beta' here: sail watch ticket-to-pr first`,
    item: { workflow: 'ticket-to-pr', dedupKey: 'ticket:FAKE-3', state: 'dispatched' },
    ticketKey: 'FAKE-3',
  });
});

test('Clean is disabled while another run leases the branch, naming that run', async () => {
  takeLease(leasesDir, 'fake://origin', FAKE_2_BRANCH, {
    runId: 'FAKE-9-01HZX3Y4Z5A6B7C8D9E0F1G2H3',
    runDir: m.root,
    pid: process.pid,
  });
  const { clean } = await actions('alpha', FAKE_2_ID);
  expect(clean?.why).toBe(
    `run ${FAKE_2_ID}: its branch ${FAKE_2_BRANCH} is leased by run FAKE-9-01HZX3Y4Z5A6B7C8D9E0F1G2H3`,
  );
  expect(clean?.enabled).toBe(false);
});

test("Clean is disabled with the resolution issues when the clone's ports cannot be resolved", async () => {
  const { clean } = await actions('alpha', FAKE_2_ID, async () => ({ refused: '/adapters/workspace: no adapter' }));
  expect(clean).toEqual({ enabled: false, removes: [], why: '/adapters/workspace: no adapter' });
});

test('with no ports given, a clone without a project.yaml disables Clean, saying so', async () => {
  const { clean } = await runActions(alpha(), FAKE_2_ID, { leasesDir, env: { SAIL_HOME: m.sailHome } });
  expect(clean?.enabled).toBe(false);
  expect(clean?.why).toBe('[sail.project.v1]  / is missing');
});

test('a run whose summary can not be read offers Rebuild beside what its status offers', async () => {
  settleQueue();
  const broken = (clone: 'alpha' | 'beta', id: string, text: string) =>
    writeFileSync(join(runDir(clone, id), 'summary.json'), text);
  broken('alpha', FAKE_2_ID, '{}');
  const failed = await actions('alpha', FAKE_2_ID);
  expect(Object.keys(failed)).toEqual(['restart', 'clean', 'rebuild']);
  expect(failed.rebuild).toEqual({
    enabled: true,
    problem: expect.stringMatching(/^summary\.json is not a sail\.summary\.v1/),
  });
  broken('beta', FAKE_3_ID, 'not json');
  const suspended = await actions('beta', FAKE_3_ID);
  expect(Object.keys(suspended)).toEqual(['resume', 'stop', 'rebuild']);
  expect(suspended.rebuild?.problem).toContain("can't be read");
  broken('beta', FAKE_4_ID, '{}');
  expect(Object.keys(await actions('beta', FAKE_4_ID))).toEqual(['restart', 'rebuild']);
});

test('a run with a readable summary, or a summary linked out of the run, offers no Rebuild', async () => {
  expect((await actions('alpha', FAKE_2_ID)).rebuild).toBeUndefined();
  const away = join(m.root, 'elsewhere.json');
  writeFileSync(away, '{}');
  const file = join(runDir('alpha', FAKE_2_ID), 'summary.json');
  rmSync(file);
  symlinkSync(away, file);
  expect((await actions('alpha', FAKE_2_ID)).rebuild).toBeUndefined();
});
