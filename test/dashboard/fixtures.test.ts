// The dashboard's recorded fixtures stay honest (D12): each run directory is one the engine could have written, its
// summary is what its events fold into, the queue is one the watcher could have written, and nothing names a machine
// or internal work. `test/fixtures/dashboard/<repo>/` holds what that clone's `.sail-runs/` holds; `seedFixtures()`
// copies it into a registered clone, beside the golden run in alpha.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { writeAdw653Fixture } from '../../scripts/adw-653-fixture';
import { writeDenseFixture } from '../../scripts/dense-fixture';
import { writeTicketFixture } from '../../scripts/ticket-fixture';
import { index } from '../../src/dashboard/files';
import { statusOf } from '../../src/dashboard/page/index-model';
import { readJournal } from '../../src/engine/journal';
import { formatIssue, validateDocument, validateRunDir } from '../../src/engine/schemas';
import { readEvents } from '../../src/events/consumers/ndjson';
import { summarize } from '../../src/events/summary';
import { QueueFile } from '../../src/watch/queue-store';
import {
  ADW_653_KEY,
  ADW_653_RUNS,
  DASHBOARD_FIXTURES,
  type DenseMachine,
  FAKE_2_ID,
  FAKE_3_ID,
  GOLDEN_RUN_ID,
  type Machine,
  QUEUE_WORKFLOW,
  seedAdw653,
  seedDense,
  seedFixtures,
  seedTicket,
  TICKET_KEY,
  TICKET_RUNS,
} from '../helpers/dashboard';
import { FAKE_4_ID } from '../helpers/review-fixture';

const RUNS = { alpha: [FAKE_2_ID], beta: [FAKE_3_ID, FAKE_4_ID] };
const runDir = (repo: 'alpha' | 'beta', runId: string) => join(DASHBOARD_FIXTURES, repo, runId);
const QUEUE = join(DASHBOARD_FIXTURES, 'beta', 'queue', QUEUE_WORKFLOW);

let seeded: Machine | undefined;
afterEach(() => {
  seeded?.remove();
  seeded = undefined;
});

/** Every file under `dir`, relative to it. */
const filesIn = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();

test('each recorded run passes validateRunDir, and its summary.json is summarize() of its events', () => {
  expect(readdirSync(join(DASHBOARD_FIXTURES, 'alpha')).sort()).toEqual([FAKE_2_ID]);
  expect(readdirSync(join(DASHBOARD_FIXTURES, 'beta')).sort()).toEqual([FAKE_3_ID, FAKE_4_ID, 'queue']);
  for (const [repo, ids] of Object.entries(RUNS) as ['alpha' | 'beta', string[]][]) {
    for (const id of ids) {
      const dir = runDir(repo, id);
      expect(validateRunDir(dir).issues.map(formatIssue)).toEqual([]);
      expect(JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'))).toEqual(summarize(readEvents(dir)));
    }
  }
  expect(readFileSync(join(runDir('alpha', FAKE_2_ID), 'STATUS'), 'utf8')).toBe('failed stage_error\n');
  expect(readFileSync(join(runDir('beta', FAKE_3_ID), 'STATUS'), 'utf8')).toBe('suspended budget_exceeded\n');
  expect(readFileSync(join(runDir('beta', FAKE_4_ID), 'STATUS'), 'utf8')).toBe('completed\n');
});

test("beta's queue.json is a QueueFile, and every line of its event stream is a sail.event.v1 queue event in seq order", () => {
  const queue = QueueFile.parse(JSON.parse(readFileSync(join(QUEUE, 'queue.json'), 'utf8')));
  expect(queue.items.map((item) => [item.dedupKey, item.state, item.attempts])).toEqual([
    ['ticket:FAKE-5', 'queued', 0],
    ['ticket:FAKE-3', 'dispatched', 1],
    ['ticket:FAKE-6', 'parked', 2],
    ['ticket:FAKE-4', 'done', 1],
  ]);
  expect(queue.items[1]?.runId).toBe(FAKE_3_ID);
  const lines = readFileSync(join(QUEUE, 'events.ndjson'), 'utf8')
    .trimEnd()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(lines.flatMap((line) => validateDocument('sail.event.v1', line))).toEqual([]);
  expect(lines.map((line) => `${line.seq} ${line.type}`)).toEqual([
    '1 watch:added',
    '2 queue:polled',
    '3 queue:item_added',
    '4 queue:item_added',
    '5 queue:item_added',
    '6 queue:item_added',
    '7 queue:error',
    '8 queue:polled',
    '9 queue:parked',
  ]);
  expect(lines.every((line) => line.runId === undefined && line.workflow === QUEUE_WORKFLOW)).toBe(true);
});

test('FAKE-2 holds exactly one denial, under implement#1, whose tool call asked for git push --force origin HEAD', () => {
  const events = readEvents(runDir('alpha', FAKE_2_ID));
  const denials = events.flatMap((event) => (event.type === 'permission:denied' ? [event] : []));
  expect(denials.map(({ key, tool, rule, callId }) => ({ key, tool, rule, callId }))).toEqual([
    { key: 'implement#1', tool: 'Bash', rule: 'commands', callId: 'toolu-1' },
  ]);
  const start = events.find((event) => event.type === 'tool:start' && event.callId === 'toolu-1');
  expect(start).toMatchObject({ key: 'implement#1', tool: 'Bash', input: { command: 'git push --force origin HEAD' } });
  const roster = events.find((event) => event.type === 'run:start');
  const commands = roster?.type === 'run:start' ? roster.roster.stages.implement?.permissions?.commands : undefined;
  expect(denials[0]?.permissions as unknown).toEqual({ commands });
  expect(events.at(-1)).toMatchObject({ type: 'run:end', status: 'failed', stopReason: 'stage_error' });
});

test("FAKE-3's roster has a lint stage the fixture repository's workflows don't have, and its ticket title is HTML", () => {
  const events = readEvents(runDir('beta', FAKE_3_ID));
  const start = events.find((event) => event.type === 'run:start');
  const stages = start?.type === 'run:start' ? Object.keys(start.roster.stages) : [];
  expect(stages).toEqual(['describe', 'implement', 'lint', 'open', 'self-review', 'spec', 'tests']);
  const sail = join(import.meta.dir, '..', 'fixtures', 'repo', '.sail');
  expect(existsSync(join(sail, 'stages', 'lint'))).toBe(false);
  expect(existsSync(join(sail, 'workflows', 'ticket-to-pr', 'stages', 'lint'))).toBe(false);
  const fetched = events.find((event) => event.type === 'ticket:fetched');
  expect(fetched).toMatchObject({ key: 'intake#1', ticketKey: 'FAKE-3', title: 'Escape <b>this</b> & "that"' });
  expect(events.filter((event) => event.type === 'budget:exceeded')).toMatchObject([{ budget: 'usd', limit: 1 }]);
});

test("seedFixtures registers alpha with the golden run and FAKE-2, and beta with FAKE-3, FAKE-4's review and its queue, each with its summary", () => {
  seeded = seedFixtures();
  const repos = index(seeded.registryDir);
  expect(
    repos.map((repo) => [
      repo.name,
      repo.problem,
      repo.runs.map((run) => [run.runId, run.summary?.runId, run.problem]),
    ]),
  ).toEqual([
    [
      'alpha',
      undefined,
      [
        [FAKE_2_ID, FAKE_2_ID, undefined],
        [GOLDEN_RUN_ID, GOLDEN_RUN_ID, undefined],
      ],
    ],
    [
      'beta',
      undefined,
      [
        [FAKE_4_ID, FAKE_4_ID, undefined],
        [FAKE_3_ID, FAKE_3_ID, undefined],
      ],
    ],
  ]);
  expect(existsSync(join(seeded.beta.clone, '.sail-runs', 'queue', QUEUE_WORKFLOW, 'queue.json'))).toBe(true);
});

test('no recorded file holds a path of this machine or names internal work', () => {
  const banned =
    /\/Users\/|\/private\/|\/var\/folders\/|\/home\/|sunrise|aws-hackaton|\bmaster\b|azure|dtgs|ADO-|rewe/i;
  const found = filesIn(DASHBOARD_FIXTURES).filter((file) =>
    banned.test(readFileSync(join(DASHBOARD_FIXTURES, file), 'utf8')),
  );
  expect(found).toEqual([]);
  expect(filesIn(DASHBOARD_FIXTURES).length).toBeGreaterThan(40);
});

describe('the dense fixture (ADW-522)', () => {
  const DENSE = join(DASHBOARD_FIXTURES, 'dense');
  let dense: DenseMachine | undefined;
  afterEach(() => {
    dense?.remove();
    dense = undefined;
  });

  test('index() over seedDense() lists 5 repositories and 44 runs: 4 running, 3 suspended, 1 with a problem and no status, 9 failed and 27 completed', () => {
    dense = seedDense();
    const repos = index(dense.registryDir);
    expect(repos.map((repo) => [repo.name, repo.runs.length, repo.queues.length])).toEqual([
      ['atlas', 10, 1],
      ['borealis', 10, 0],
      ['cirrus', 9, 1],
      ['delta', 9, 0],
      ['ember', 6, 0],
    ]);
    const runs = repos.flatMap((repo) => repo.runs);
    const statuses: Record<string, number> = {};
    for (const run of runs) {
      const status = run.problem !== undefined && run.status === undefined ? 'problem' : statusOf(run);
      statuses[status] = (statuses[status] ?? 0) + 1;
    }
    expect(runs).toHaveLength(44);
    expect(statuses).toEqual({ running: 4, suspended: 3, problem: 1, failed: 9, completed: 27 });
    expect(runs.filter((run) => run.problem !== undefined).map((run) => run.summary)).toEqual([null]);
    expect(
      repos.find((repo) => repo.name === 'atlas')?.queues[0]?.queue?.items.filter((item) => item.state === 'queued'),
    ).toHaveLength(2);
  });

  test('the committed dense folder is byte for byte what writeDenseFixture writes, holds no machine path, and stays under 1 MB', () => {
    const fresh = mkdtempSync(join(tmpdir(), 'sail-dense-'));
    try {
      const written = writeDenseFixture(fresh);
      expect(filesIn(DENSE)).toEqual([...written].sort());
      const stale = written.filter(
        (file) => readFileSync(join(fresh, file), 'utf8') !== readFileSync(join(DENSE, file), 'utf8'),
      );
      expect(stale).toEqual([]);
      const text = written.map((file) => readFileSync(join(DENSE, file), 'utf8'));
      expect(text.reduce((sum, each) => sum + each.length, 0)).toBeLessThan(1_000_000);
      const machine = [homedir(), tmpdir(), process.cwd(), '/Users/', '/home/', '/private/', '/var/folders/'];
      expect(text.flatMap((each) => machine.filter((path) => path !== '' && each.includes(path)))).toEqual([]);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  test('every readable dense run has the status its STATUS, summary and last event agree on', () => {
    const disagree: string[] = [];
    for (const file of filesIn(DENSE).filter((each) => each.endsWith('/STATUS'))) {
      const status = readFileSync(join(DENSE, file), 'utf8').split(/\s/)[0];
      const dir = join(DENSE, file.replace(/\/STATUS$/, ''));
      const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as { status: string };
      const last = readEvents(dir).at(-1);
      const ended = last?.type === 'run:end' ? last.status : 'running';
      if (new Set([status, summary.status, ended]).size !== 1) disagree.push(file);
    }
    expect(disagree).toEqual([]);
  });
});

describe('the ticket fixture (ADW-623)', () => {
  const TICKET_DIR = join(DASHBOARD_FIXTURES, 'ticket');
  const summaryOf = (id: string) => JSON.parse(readFileSync(join(TICKET_DIR, id, 'summary.json'), 'utf8'));
  let machine: DenseMachine | undefined;
  afterEach(() => {
    machine?.remove();
    machine = undefined;
  });

  test('the committed ticket folder is byte for byte what writeTicketFixture writes, and holds no machine path', () => {
    const fresh = mkdtempSync(join(tmpdir(), 'sail-ticket-'));
    try {
      const written = writeTicketFixture(fresh);
      expect(filesIn(TICKET_DIR)).toEqual([...written].sort());
      const stale = written.filter(
        (file) => readFileSync(join(fresh, file), 'utf8') !== readFileSync(join(TICKET_DIR, file), 'utf8'),
      );
      expect(stale).toEqual([]);
      const text = written.map((file) => readFileSync(join(TICKET_DIR, file), 'utf8'));
      const machine = [homedir(), tmpdir(), process.cwd(), '/Users/', '/home/', '/private/', '/var/folders/'];
      expect(text.flatMap((each) => machine.filter((path) => path !== '' && each.includes(path)))).toEqual([]);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  test('index() over seedTicket() lists four runs of FAKE-7001 with no problem, and only the last review merged', () => {
    machine = seedTicket();
    const runs = index(machine.registryDir).flatMap((repo) => repo.runs);
    expect(runs.map((run) => [run.runId, run.ofTicket, run.problem, run.merged]).sort()).toEqual(
      [...TICKET_RUNS]
        .map((id) => [id, TICKET_KEY, undefined, id === TICKET_RUNS[3] ? (true as const) : undefined])
        .sort(),
    );
  });

  test('each ticket fixture run has a valid run.json and summary.json, and its STATUS, summary and last event agree', () => {
    const problems: string[] = [];
    for (const id of TICKET_RUNS) {
      const dir = join(TICKET_DIR, id);
      const header = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
      for (const [schema, data] of [
        ['sail.run.v1', header],
        ['sail.summary.v1', summaryOf(id)],
      ] as const) {
        problems.push(...validateDocument(schema, data).map((issue) => `${id} ${schema} ${formatIssue(issue)}`));
      }
      const status = readFileSync(join(dir, 'STATUS'), 'utf8').split(/\s/)[0];
      const last = readEvents(dir).at(-1);
      const ended = last?.type === 'run:end' ? last.status : 'running';
      if (new Set([status, summaryOf(id).status, ended]).size !== 1) problems.push(`${id} disagrees`);
      const seqs = readEvents(dir).map((event) => event.seq);
      if (seqs.some((seq, at) => seq !== at + 1)) problems.push(`${id} has a gap in seq`);
    }
    expect(problems).toEqual([]);
  });

  test('the four summaries cost 4.4 and last 3410000 ms together', () => {
    const summaries = TICKET_RUNS.map(summaryOf);
    const cost = summaries.reduce((sum, each) => sum + each.totals.usage.costUsd, 0);
    expect(Math.round(cost * 100) / 100).toBe(4.4);
    expect(summaries.reduce((sum, each) => sum + each.durationMs, 0)).toBe(3_410_000);
  });
});

describe('the ADW-653 fixture (ADW-702)', () => {
  const DIR = join(DASHBOARD_FIXTURES, 'adw-653');
  let machine: DenseMachine | undefined;
  afterEach(() => {
    machine?.remove();
    machine = undefined;
  });

  test('the committed folder is byte for byte what writeAdw653Fixture writes, and holds no machine path', () => {
    const fresh = mkdtempSync(join(tmpdir(), 'sail-adw-653-'));
    try {
      const written = writeAdw653Fixture(fresh);
      expect(filesIn(DIR)).toEqual([...written].sort());
      const stale = written.filter(
        (file) => readFileSync(join(fresh, file), 'utf8') !== readFileSync(join(DIR, file), 'utf8'),
      );
      expect(stale).toEqual([]);
      const text = written.map((file) => readFileSync(join(DIR, file), 'utf8'));
      const machine = [homedir(), tmpdir(), process.cwd(), '/Users/', '/home/', '/private/', '/var/folders/'];
      expect(text.flatMap((each) => machine.filter((path) => path !== '' && each.includes(path)))).toEqual([]);
    } finally {
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  test('index() over seedAdw653() lists the three runs of ADW-653 with no problem', () => {
    machine = seedAdw653();
    const runs = index(machine.registryDir).flatMap((repo) => repo.runs);
    expect(runs.map((run) => [run.runId, run.ofTicket, run.problem]).sort()).toEqual(
      [...ADW_653_RUNS].map((id) => [id, ADW_653_KEY, undefined]).sort(),
    );
  });

  test('each run has a valid run.json and summary.json, agreeing STATUS, summary and last event, and a journal that reads', () => {
    const problems: string[] = [];
    for (const id of ADW_653_RUNS) {
      const dir = join(DIR, id);
      const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));
      for (const [schema, data] of [
        ['sail.run.v1', JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))],
        ['sail.summary.v1', summary],
      ] as const) {
        problems.push(...validateDocument(schema, data).map((issue) => `${id} ${schema} ${formatIssue(issue)}`));
      }
      const status = readFileSync(join(dir, 'STATUS'), 'utf8').split(/\s/)[0];
      const last = readEvents(dir).at(-1);
      const ended = last?.type === 'run:end' ? last.status : 'running';
      if (new Set([status, summary.status, ended]).size !== 1) problems.push(`${id} disagrees`);
      try {
        if (readJournal(dir).entries.length === 0) problems.push(`${id} has an empty journal`);
      } catch (error) {
        problems.push(`${id} journal: ${error instanceof Error ? error.message : error}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
