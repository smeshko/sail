// What the dashboard reads: repositories from the registry, their runs, and a call's files, every path built from a
// registry entry and checked to stay inside its run directory. Each refusal first finds what it should, so a resolver
// that refuses everything fails too.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  callFile,
  findRepo,
  findRunDir,
  type IndexRepo,
  index,
  intakeTitle,
  type RunCache,
  type RunItem,
  readSummary,
  repos,
  runItems,
} from '../../src/dashboard/files';
import { readEvents } from '../../src/events/consumers/ndjson';
import {
  appendEvent,
  appendStageEnd,
  betaWatcher,
  entryOf,
  GOLDEN_RUN,
  GOLDEN_RUN_ID,
  type Machine,
  machine,
  runningCopy,
  SECRET,
  seedFixtures,
  treeHash,
} from '../helpers/dashboard';

let m: Machine;
beforeEach(() => {
  m = machine();
});
afterEach(() => m.remove());

const golden = (name: string) => JSON.parse(readFileSync(join(GOLDEN_RUN, name), 'utf8'));

/** The golden run as the dashboard lists it. */
const goldenItem = () => ({
  runId: GOLDEN_RUN_ID,
  workflow: 'ticket-to-pr@1',
  startedAt: golden('run.json').startedAt,
  status: { status: 'completed' as const },
  source: { kind: 'ticket' as const, ticketKey: 'FAKE-1', via: 'cli' as const, forced: [] },
  ofTicket: 'FAKE-1',
  summary: golden('summary.json'),
});

test('two registered clones are listed side by side, each with its run, its status, source and summary, and reading changes nothing', () => {
  const before = treeHash(m.root);
  expect(repos(m.registryDir)).toEqual({ repos: [entryOf(m.alpha), entryOf(m.beta)], problems: [] });
  expect(findRepo(m.registryDir, 'beta')).toEqual(entryOf(m.beta));
  expect(runItems(entryOf(m.alpha))).toEqual([goldenItem()]);
  expect(runItems(entryOf(m.beta))).toEqual([goldenItem()]);
  expect(index(m.registryDir)).toEqual([
    { ...entryOf(m.alpha), runs: [goldenItem()], queues: [], offers: WATCH_ONLY },
    { ...entryOf(m.beta), runs: [goldenItem()], queues: [], offers: WATCH_ONLY },
  ]);
  expect(treeHash(m.root)).toBe(before);
});

const WATCH_ONLY = { watch: { enabled: true }, start: { enabled: true, workflows: [] }, workflows: {} };

describe("a run's title from its intake (ADW-550)", () => {
  const out = () => join(m.alpha.runDir, '00-intake', 'call-1', 'out');
  /** Makes alpha's run one started from pull request 12, as its header and summary name it, with the intake's `pr.json`. */
  const asPullRequest = (pr: string) => {
    const source = { kind: 'pr', number: 12, headSha: 'ab78cf54098a7c45d1b70f4240cf1013784d4036', via: 'watch' };
    const header = golden('run.json');
    writeFileSync(join(m.alpha.runDir, 'run.json'), JSON.stringify({ ...header, source: { ...source, forced: [] } }));
    const { ticket: _, ...summary } = golden('summary.json');
    writeFileSync(join(m.alpha.runDir, 'summary.json'), JSON.stringify({ ...summary, source }));
    rmSync(join(out(), 'ticket.json'));
    writeFileSync(join(out(), 'pr.json'), pr);
  };

  test("a pull-request run, whose summary names no ticket, is listed with the title of its intake's pr.json", () => {
    asPullRequest(JSON.stringify({ number: 12, title: 'feat: shout the greeting', body: 'long' }));
    const [item] = runItems(entryOf(m.alpha));
    expect(item?.problem).toBeUndefined();
    expect(item?.summary?.ticket).toBeUndefined();
    expect(item?.source).toMatchObject({ kind: 'pr', number: 12 });
    expect(item?.title).toBe('feat: shout the greeting');
    // the ticket run beside it names its ticket in its summary, so nothing more is read for it
    expect(runItems(entryOf(m.beta))).toEqual([goldenItem()]);
  });

  test('a ticket run whose summary names no ticket, as a seeded run, is listed with the title of its ticket.json', () => {
    const { ticket, ...summary } = golden('summary.json');
    writeFileSync(join(m.alpha.runDir, 'summary.json'), JSON.stringify(summary));
    const [item] = runItems(entryOf(m.alpha));
    expect(item?.summary?.ticket).toBeUndefined();
    expect(item?.title).toBe(ticket.title);
  });

  test("a tick run, whose summary names no ticket, is listed with the title of its intake's tick.json", () => {
    const tick = { kind: 'tick', workflow: 'sweep', dueAt: '2026-10-01T08:30:00.000Z', via: 'cli' };
    writeFileSync(
      join(m.alpha.runDir, 'run.json'),
      JSON.stringify({ ...golden('run.json'), source: { ...tick, forced: [] } }),
    );
    const { ticket: _, ...summary } = golden('summary.json');
    writeFileSync(join(m.alpha.runDir, 'summary.json'), JSON.stringify({ ...summary, source: tick }));
    rmSync(join(out(), 'ticket.json'));
    writeFileSync(
      join(out(), 'tick.json'),
      JSON.stringify({ workflow: 'sweep', dueAt: tick.dueAt, title: `sweep tick ${tick.dueAt}` }),
    );
    const [item] = runItems(entryOf(m.alpha));
    expect(item?.problem).toBeUndefined();
    expect(item?.source).toMatchObject({ kind: 'tick', workflow: 'sweep' });
    expect(item?.title).toBe('sweep tick 2026-10-01T08:30:00.000Z');
  });

  test.each([
    ['not JSON yet', '{"title": "half'],
    ['null', 'null'],
    ['no title', '{"number": 12}'],
    ['a title that is not text', '{"title": 12}'],
    ['a blank title', '{"title": "  "}'],
  ])('a pr.json that is %s gives no title, and the run is still listed', (_, text) => {
    asPullRequest(text);
    const [item] = runItems(entryOf(m.alpha));
    expect([item?.runId, item?.source?.kind, item?.problem]).toEqual([GOLDEN_RUN_ID, 'pr', undefined]);
    expect(item && 'title' in item).toBe(false);
  });

  test('a run with no pr.json has no title until the file is written, and a title once read is not read again', () => {
    asPullRequest('{"title": "first"}');
    rmSync(join(out(), 'pr.json'));
    expect(intakeTitle(m.alpha.runDir, 'pr')).toBeUndefined();
    writeFileSync(join(out(), 'pr.json'), '{"title": "first"}');
    expect(intakeTitle(m.alpha.runDir, 'pr')).toBe('first');
    writeFileSync(join(out(), 'pr.json'), '{"title": "second"}');
    expect(intakeTitle(m.alpha.runDir, 'pr')).toBe('first');
  });

  test('a pr.json that links out of the run gives no title, where the same file inside it gives one', () => {
    asPullRequest('{"title": "inside"}');
    const outside = join(m.root, 'outside.json');
    writeFileSync(outside, '{"title": "outside"}');
    rmSync(join(out(), 'pr.json'));
    symlinkSync(outside, join(out(), 'pr.json'));
    expect(intakeTitle(m.alpha.runDir, 'pr')).toBeUndefined();
    rmSync(join(out(), 'pr.json'));
    writeFileSync(join(out(), 'pr.json'), '{"title": "inside"}');
    expect(intakeTitle(m.alpha.runDir, 'pr')).toBe('inside');
  });
});

test('a clone whose .sail/ was deleted is listed with a problem and no runs, beside the one that still has its run', () => {
  rmSync(m.alpha.sailDir, { recursive: true });
  const listed = repos(m.registryDir).repos;
  expect(listed.map((repo) => [repo.name, typeof repo.problem])).toEqual([
    ['alpha', 'string'],
    ['beta', 'undefined'],
  ]);
  expect(listed[0]?.problem).toContain(m.alpha.sailDir);
  expect(runItems(entryOf(m.alpha))).toEqual([]);
  expect(index(m.registryDir).map((repo) => [repo.name, repo.runs.length])).toEqual([
    ['alpha', 0],
    ['beta', 1],
  ]);
});

test('an unregistered repository name finds nothing, and a registered one its entry', () => {
  expect(findRepo(m.registryDir, 'alpha')).toEqual(entryOf(m.alpha));
  expect(findRepo(m.registryDir, 'gamma')).toBeUndefined();
  expect(findRepo(m.registryDir, '../alpha')).toBeUndefined();
});

test.each([
  ['..', '..'],
  ['.', '.'],
  ['a path', `${GOLDEN_RUN_ID}/00-intake`],
  ['an encoded separator, decoded', decodeURIComponent(`..%2F..%2F${GOLDEN_RUN_ID}`)],
  ['a directory without run.json', 'fake'],
  ['a symlink to a run outside .sail-runs/', 'escape'],
  ['a symlink to a run in a sibling whose name starts the same', 'sibling'],
  ['a path that comes back to the run', `${GOLDEN_RUN_ID}/../${GOLDEN_RUN_ID}`],
])('findRunDir finds the golden run, and refuses %s', (_, runId) => {
  const runs = join(m.alpha.clone, '.sail-runs');
  mkdirSync(join(runs, 'fake'));
  writeFileSync(join(runs, 'fake', 'STATUS'), 'completed\n');
  const away = join(m.outside, 'run');
  cpSync(GOLDEN_RUN, away, { recursive: true });
  symlinkSync(away, join(runs, 'escape'));
  const beside = join(`${runs}-old`, 'run');
  cpSync(GOLDEN_RUN, beside, { recursive: true });
  symlinkSync(beside, join(runs, 'sibling'));
  expect(findRunDir(entryOf(m.alpha), GOLDEN_RUN_ID)).toBe(m.alpha.runDir);
  expect(findRunDir(entryOf(m.alpha), runId)).toEqual({ missing: expect.any(String) });
});

test("callFile finds a stage call through stage:end, a script call's log, and a step through the last step:end with its key", () => {
  const run = m.alpha.runDir;
  expect(callFile(run, 'implement#1', 'result.json')).toBe(join(run, '02-implement/call-1/result.json'));
  expect(callFile(run, 'tests#1', 'stdout.log')).toBe(join(run, '03-tests/call-1/stdout.log'));
  expect(callFile(run, 'spec#1', 'session.log')).toBe(join(run, '01-spec/call-1/session.log'));
  expect(callFile(run, 'intake#1', 'result.json')).toBe(join(run, '00-intake/call-1/result.json'));
  expect(callFile(run, 'publish#1/describe', 'session.log')).toBe(
    join(run, '05-publish/call-1/steps/1-describe/session.log'),
  );
  expect(callFile(run, 'publish#1/open', 'stdout.log')).toBe(join(run, '05-publish/call-1/steps/2-open/stdout.log'));
});

test("callFile finds a running step's file through its last step:start, its index and its try", () => {
  const run = m.alpha.runDir;
  const start = (tryNumber: number) =>
    appendEvent(run, 'step:start', {
      key: 'publish#1/open',
      stage: 'publish',
      step: 'open',
      index: 2,
      of: 2,
      kind: 'script',
      try: tryNumber,
    });
  for (const dir of ['2-open/try-2', '1-describe/try-3']) {
    mkdirSync(join(run, '05-publish/call-1/steps', dir), { recursive: true });
    writeFileSync(
      join(run, '05-publish/call-1/steps', dir, dir.includes('open') ? 'stdout.log' : 'session.log'),
      'x\n',
    );
  }
  start(2);
  expect(callFile(run, 'publish#1/open', 'stdout.log')).toBe(
    join(run, '05-publish/call-1/steps/2-open/try-2/stdout.log'),
  );
  start(1);
  expect(callFile(run, 'publish#1/open', 'stdout.log')).toBe(join(run, '05-publish/call-1/steps/2-open/stdout.log'));
  appendEvent(run, 'step:end', {
    key: 'publish#1/open',
    step: 'open',
    try: 1,
    outcome: 'passed',
    resultPath: '05-publish/call-1/steps/2-open/result.json',
  });
  expect(callFile(run, 'publish#1/open', 'stderr.log')).toBe(join(run, '05-publish/call-1/steps/2-open/stderr.log'));
  appendEvent(run, 'step:start', {
    key: 'publish#1/describe',
    stage: 'publish',
    step: 'describe',
    index: 1,
    of: 2,
    kind: 'agent',
    try: 3,
  });
  expect(callFile(run, 'publish#1/describe', 'session.log')).toBe(
    join(run, '05-publish/call-1/steps/1-describe/try-3/session.log'),
  );
});

test('callFile finds no running step file for a step key whose step part is ..', () => {
  const run = m.alpha.runDir;
  appendEvent(run, 'step:start', {
    key: 'publish#1/..',
    stage: 'publish',
    step: '..',
    index: 2,
    of: 2,
    kind: 'script',
    try: 1,
  });
  expect(callFile(run, 'publish#1/..', 'stdout.log')).toEqual({ missing: expect.any(String) });
});

test('callFile finds no running step file for a step:start with no index', () => {
  const run = m.alpha.runDir;
  mkdirSync(join(run, '05-publish/call-2/steps/2-open'), { recursive: true });
  writeFileSync(join(run, '05-publish/call-2/steps/2-open/stdout.log'), 'x\n');
  appendEvent(run, 'step:start', {
    key: 'publish#2/open',
    stage: 'publish',
    step: 'open',
    of: 2,
    kind: 'script',
    try: 1,
  });
  expect(callFile(run, 'publish#2/open', 'stdout.log')).toEqual({ missing: expect.any(String) });
});

test.each([
  ['an unknown key', 'nope#1', 'result.json', () => {}],
  ['a name outside the four', 'implement#1', 'prompt.md', () => {}],
  ['a produced file by name', 'implement#1', 'diff.patch', () => {}],
  [
    'an absolute resultPath',
    'evil#1',
    'result.json',
    (m: Machine) => appendStageEnd(m.alpha.runDir, 'evil#1', join(m.outside, 'result.json')),
  ],
  [
    'a resultPath with .. segments',
    'evil#1',
    'result.json',
    (m: Machine) => appendStageEnd(m.alpha.runDir, 'evil#1', '../../../outside/result.json'),
  ],
  [
    'a resultPath with an empty segment',
    'evil#1',
    'stdout.log',
    (m: Machine) => appendStageEnd(m.alpha.runDir, 'evil#1', '03-tests//call-1/result.json'),
  ],
  [
    'a resultPath that is not a result.json',
    'evil#1',
    'result.json',
    (m: Machine) => appendStageEnd(m.alpha.runDir, 'evil#1', '01-spec/call-1/out/spec.md'),
  ],
  [
    'a session.log that links out of the run',
    'spec#1',
    'session.log',
    (m: Machine) => {
      const log = join(m.alpha.runDir, '01-spec/call-1/session.log');
      rmSync(log);
      symlinkSync(join(m.outside, 'session.log'), log);
    },
  ],
  [
    'a call directory that links out of the run',
    'evil#1',
    'stdout.log',
    (m: Machine) => {
      symlinkSync(m.outside, join(m.alpha.runDir, '03-tests/call-9'));
      appendStageEnd(m.alpha.runDir, 'evil#1', '03-tests/call-9/result.json');
    },
  ],
] as const)("callFile finds a call's result, and refuses %s", (_, key, name, tamper) => {
  tamper(m);
  expect(callFile(m.alpha.runDir, 'implement#1', 'result.json')).toBe(
    join(m.alpha.runDir, '02-implement/call-1/result.json'),
  );
  expect(callFile(m.alpha.runDir, key, name)).toEqual({ missing: expect.any(String) });
});

test.each([
  ['summary.json', (m: Machine) => join(m.outside, 'creds.json')],
  ['STATUS', (m: Machine) => join(m.outside, 'secret.txt')],
  ['run.json', (m: Machine) => join(m.outside, 'secret.txt')],
  ['summary.json', (m: Machine) => join(m.beta.runDir, 'summary.json')],
] as const)(
  'a run whose %s links out of it is listed with a problem and nothing read from it (review #1.2)',
  (name, target) => {
    writeFileSync(join(m.outside, 'creds.json'), `${JSON.stringify({ token: SECRET })}\n`);
    rmSync(join(m.alpha.runDir, name));
    symlinkSync(target(m), join(m.alpha.runDir, name));
    const [item] = runItems(entryOf(m.alpha));
    expect(item).toEqual({ runId: GOLDEN_RUN_ID, summary: null, problem: expect.stringContaining(name) });
    expect(JSON.stringify(index(m.registryDir))).not.toContain(SECRET.slice(0, 13));
    expect(runItems(entryOf(m.beta))).toEqual([goldenItem()]);
  },
);

test.each([
  ['an empty object', '{}'],
  ['calls that are not a list', JSON.stringify({ ...golden('summary.json'), calls: {} })],
  ['a source that is null', JSON.stringify({ ...golden('summary.json'), source: null })],
])(
  'a run whose summary.json is %s is listed with no summary and a problem naming it, and the other clone is untouched (review R1-1)',
  (_, text) => {
    writeFileSync(join(m.alpha.runDir, 'summary.json'), text);
    const [item] = runItems(entryOf(m.alpha));
    expect(item?.summary).toBeNull();
    expect(item?.problem).toContain('summary.json is not a sail.summary.v1');
    // Its title is then the one its intake wrote, so its row still says what it is (ADW-550).
    expect({ ...item, summary: undefined, problem: undefined }).toEqual({
      ...goldenItem(),
      summary: undefined,
      problem: undefined,
      title: golden('summary.json').ticket.title,
    });
    expect(runItems(entryOf(m.beta))).toEqual([goldenItem()]);
  },
);

test("a running call's log is found in its call directory before its end, a corrective try's in its try directory, and one that links out is refused (review R3-2)", () => {
  const { dir, rest } = runningCopy(m, 1);
  const lines = rest.map((line) => JSON.parse(line) as { type: string; key?: string });
  const start = lines.findIndex((event) => event.type === 'stage:start' && event.key === 'tests#1');
  const end = lines.findIndex((event) => event.type === 'stage:end' && event.key === 'tests#1');
  const append = (from: number, to: number) =>
    appendFileSync(
      join(dir, 'events.ndjson'),
      rest
        .slice(from, to)
        .map((line) => `${line}\n`)
        .join(''),
    );
  /** tests#1's stage:start again, as try `n`, after every event so far. */
  const retry = (n: number) => {
    const seq = readEvents(dir).length + 1;
    appendFileSync(join(dir, 'events.ndjson'), `${JSON.stringify({ ...lines[start], seq, try: n })}\n`);
  };
  append(0, start + 1);
  expect(callFile(dir, 'tests#1', 'stdout.log')).toBe(join(dir, '03-tests/call-1/stdout.log'));
  expect(callFile(dir, 'intake#1', 'stdout.log')).toEqual({ missing: expect.any(String) });
  append(start + 1, end + 1);
  expect(callFile(dir, 'tests#1', 'stdout.log')).toBe(join(dir, '03-tests/call-1/stdout.log'));
  mkdirSync(join(dir, '03-tests/call-1/try-2'));
  writeFileSync(join(dir, '03-tests/call-1/try-2/stdout.log'), 'try 2\n');
  retry(2);
  expect(callFile(dir, 'tests#1', 'stdout.log')).toBe(join(dir, '03-tests/call-1/try-2/stdout.log'));
  writeFileSync(join(m.outside, 'stdout.log'), `${SECRET}\n`);
  symlinkSync(m.outside, join(dir, '03-tests/call-1/try-3'));
  retry(3);
  expect(callFile(dir, 'tests#1', 'stdout.log')).toEqual({ missing: expect.any(String) });
  expect(callFile(dir, 'nope#1', 'stdout.log')).toEqual({ missing: expect.any(String) });
});

const watchingOf = (name: string) => index(m.registryDir).find((repo) => repo.name === name)?.watching;

test('index carries watching { pid, workflows } for a repository whose live watcher runs in its .sail/, the set empty once it is unwatched', () => {
  expect(watchingOf('beta')).toBeUndefined();
  betaWatcher(m, { pid: process.pid, sailDir: m.beta.sailDir });
  expect(watchingOf('beta')).toEqual({ pid: process.pid, workflows: ['ticket-to-pr'] });
  betaWatcher(m, { pid: process.pid, sailDir: m.beta.sailDir }, true);
  expect(watchingOf('beta')).toEqual({ pid: process.pid, workflows: [] });
  expect(watchingOf('alpha')).toBeUndefined();
});

test('index leaves watching out for a dead pid and for a watcher in another clone', () => {
  betaWatcher(m, { pid: 2 ** 22 + 12345, sailDir: m.beta.sailDir });
  expect(watchingOf('beta')).toBeUndefined();
  betaWatcher(m, { pid: process.pid, sailDir: m.alpha.sailDir });
  expect(watchingOf('beta')).toBeUndefined();
});

const betaQueueWatch = () => index(m.registryDir).find((repo) => repo.name === 'beta')?.queues[0]?.watch;

test("index gives a queue view its workflow's watch state from the live watcher, whatever the queue's last watch event", () => {
  const fixture = seedFixtures();
  m.remove();
  m = fixture;
  expect(betaQueueWatch()).toEqual({
    state: 'watcher not running',
    why: "no watcher is running for 'beta': sail watch ticket-to-pr first",
  });
  betaWatcher(m, { pid: process.pid, sailDir: m.beta.sailDir });
  expect(betaQueueWatch()).toEqual({ state: 'watched' });
  betaWatcher(m, { pid: process.pid, sailDir: m.beta.sailDir }, true);
  expect(betaQueueWatch()).toEqual({
    state: 'not watched',
    why: `the watcher of 'beta' (pid ${process.pid}) does not watch 'ticket-to-pr': sail watch ticket-to-pr first`,
  });
});

test('readSummary gives the summary of a valid file, the problem of an unparsable or a wrong-schema one, and nothing for none', () => {
  m = seedFixtures();
  const dir = join(m.alpha.clone, '.sail-runs', GOLDEN_RUN_ID);
  const file = join(dir, 'summary.json');
  expect(readSummary(dir)).toEqual({ summary: golden('summary.json') });
  writeFileSync(file, 'not json');
  expect(readSummary(dir).problem).toStartWith(`${file} can't be read: `);
  expect(readSummary(dir).summary).toBeUndefined();
  writeFileSync(file, '{}');
  expect(readSummary(dir).problem).toStartWith('summary.json is not a sail.summary.v1');
  rmSync(file);
  expect(readSummary(dir)).toEqual({});
});

describe("a run's ticket and whether it merged (ADW-623)", () => {
  const out = () => join(m.alpha.runDir, '00-intake', 'call-1', 'out');
  const item = () => runItems(entryOf(m.alpha))[0];
  /** Makes alpha's run one started from pull request 12, with `pr` as its intake's pr.json. */
  const asPullRequest = (pr: string) => {
    const source = { kind: 'pr', number: 12, headSha: 'ab78cf54098a7c45d1b70f4240cf1013784d4036', via: 'watch' };
    writeFileSync(
      join(m.alpha.runDir, 'run.json'),
      JSON.stringify({ ...golden('run.json'), source: { ...source, forced: [] } }),
    );
    const { ticket: _, ...summary } = golden('summary.json');
    writeFileSync(join(m.alpha.runDir, 'summary.json'), JSON.stringify({ ...summary, source }));
    rmSync(join(out(), 'ticket.json'));
    writeFileSync(join(out(), 'pr.json'), pr);
  };
  const merge = () =>
    appendEvent(m.alpha.runDir, 'codehost:merged', { number: 12, method: 'squash', sha: 'a'.repeat(40) });

  test("a ticket run's ofTicket is its source's ticket key", () => {
    expect(item()?.ofTicket).toBe('FAKE-1');
  });

  test("a pull-request run's ofTicket is the ticketKey of its pr.json", () => {
    asPullRequest('{"number": 12, "title": "t", "ticketKey": "FAKE-3"}');
    expect(item()?.ofTicket).toBe('FAKE-3');
  });

  test.each([
    ['has no ticketKey', '{"number": 12}'],
    ['is not JSON', '{"ticketKey": "FAKE'],
    ['has a ticketKey that is not text', '{"ticketKey": 3}'],
  ])('a pull-request run whose pr.json %s has no ofTicket', (_, text) => {
    asPullRequest(text);
    expect(item() && 'ofTicket' in (item() ?? {})).toBe(false);
  });

  test('a pull-request run with no pr.json, or one that links out of the run, has no ofTicket', () => {
    asPullRequest('{"ticketKey": "FAKE-3"}');
    rmSync(join(out(), 'pr.json'));
    expect(item()?.ofTicket).toBeUndefined();
    const outside = join(m.root, 'outside-pr.json');
    writeFileSync(outside, '{"ticketKey": "FAKE-3"}');
    symlinkSync(outside, join(out(), 'pr.json'));
    expect(item()?.ofTicket).toBeUndefined();
  });

  test('an ended run whose events hold codehost:merged is merged, and one without is not', () => {
    expect(item()?.merged).toBeUndefined();
    merge();
    expect(item()?.merged).toBe(true);
  });

  test('a running run whose events hold codehost:merged is not merged yet', () => {
    merge();
    writeFileSync(join(m.alpha.runDir, 'STATUS'), 'running\n');
    expect(item()?.merged).toBeUndefined();
  });

  test('a run whose message only quotes codehost:merged is not merged', () => {
    appendEvent(m.alpha.runDir, 'run:note', { message: 'the type codehost:merged is not here' });
    expect(item()?.merged).toBeUndefined();
  });

  test("a second index of the machine does not read an ended run's events again", () => {
    merge();
    expect(item()?.merged).toBe(true);
    const events = join(m.alpha.runDir, 'events.ndjson');
    writeFileSync(
      events,
      readFileSync(events, 'utf8')
        .split('\n')
        .filter((line) => !line.includes('codehost:merged'))
        .join('\n'),
    );
    expect(item()?.merged).toBe(true);
  });
});

describe('a cache keeps ended runs between passes (ADW-640)', () => {
  const STAMP = new Date('2026-10-01T00:00:00Z');
  const stamp = (dir: string) => {
    for (const name of ['STATUS', 'summary.json']) utimesSync(join(dir, name), STAMP, STAMP);
  };
  /** `count` ended runs in `clone`: only the four files a pass could read, the two it prints stamped alike. */
  const endedRuns = (clone: string, count: number): string[] => {
    const dirs: string[] = [];
    for (let at = 0; at < count; at++) {
      const dir = join(clone, '.sail-runs', `FAKE-${at}-01M3BWNZM08Q4T6V2XRJ5KWD3N`);
      mkdirSync(dir, { recursive: true });
      for (const name of ['run.json', 'STATUS', 'summary.json', 'events.ndjson']) {
        cpSync(join(GOLDEN_RUN, name), join(dir, name));
      }
      const header = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
      writeFileSync(
        join(dir, 'run.json'),
        JSON.stringify({ ...header, runId: `FAKE-${at}-01M3BWNZM08Q4T6V2XRJ5KWD3N` }),
      );
      stamp(dir);
      dirs.push(dir);
    }
    return dirs;
  };
  const runsOf = (cache?: RunCache) => (index(m.registryDir, cache)[0] as IndexRepo).runs;
  const find = (runs: RunItem[], dir: string) => runs.find((run) => dir.endsWith(run.runId));

  test('a second pass over 2,000 ended runs reads none of their files, and a pass with no cache does', () => {
    rmSync(m.alpha.runDir, { recursive: true });
    const dirs = endedRuns(m.alpha.clone, 2000);
    const cache: RunCache = new Map();
    const first = index(m.registryDir, cache);
    expect((first[0] as IndexRepo).runs).toHaveLength(2000);
    expect((first[0] as IndexRepo).runs.every((run) => run.problem === undefined && run.summary !== null)).toBe(true);
    for (const dir of dirs) {
      writeFileSync(join(dir, 'run.json'), '{');
      writeFileSync(join(dir, 'events.ndjson'), '{');
      const text = readFileSync(join(dir, 'summary.json'), 'utf8');
      writeFileSync(join(dir, 'summary.json'), 'x'.repeat(text.length));
      stamp(dir);
    }
    expect(index(m.registryDir, cache)).toEqual(first);
    expect(index(m.registryDir, cache)).toEqual(first);
    expect((index(m.registryDir)[0] as IndexRepo).runs.every((run) => run.problem !== undefined)).toBe(true);
  }, 120_000);

  test('an ended run whose STATUS is rewritten to running is listed running, and its summary is then read on every pass', () => {
    stamp(m.alpha.runDir);
    const cache: RunCache = new Map();
    expect(runsOf(cache)[0]?.status).toEqual({ status: 'completed' });
    writeFileSync(join(m.alpha.runDir, 'STATUS'), 'running\n');
    stamp(m.alpha.runDir);
    expect(runsOf(cache)[0]?.status).toEqual({ status: 'running' });
    const text = readFileSync(join(m.alpha.runDir, 'summary.json'), 'utf8');
    const changed = text.replace('FAKE-1', 'FAKE-9');
    expect(changed).toHaveLength(text.length);
    writeFileSync(join(m.alpha.runDir, 'summary.json'), changed);
    stamp(m.alpha.runDir);
    expect(JSON.stringify(runsOf(cache)[0]?.summary)).toContain('FAKE-9');
  });

  test('an ended run whose summary.json is rewritten is listed with the new summary', () => {
    const cache: RunCache = new Map();
    expect(runsOf(cache)[0]?.summary).toEqual(golden('summary.json'));
    const next = { ...golden('summary.json'), totals: { ...golden('summary.json').totals, stageCalls: 99 } };
    writeFileSync(join(m.alpha.runDir, 'summary.json'), `${JSON.stringify(next, null, 2)}\n`);
    expect(runsOf(cache)[0]?.summary).toEqual(next);
  });

  test('a run whose directory is removed leaves the next pass and the cache, and a repository removed from the registry leaves too', () => {
    const [extra] = endedRuns(m.alpha.clone, 1);
    const cache: RunCache = new Map();
    expect(runsOf(cache)).toHaveLength(2);
    expect(cache.get(m.alpha.sailDir)?.has(extra as string)).toBe(true);
    rmSync(extra as string, { recursive: true });
    expect(runsOf(cache).map((run) => run.runId)).toEqual([GOLDEN_RUN_ID]);
    expect([...(cache.get(m.alpha.sailDir)?.keys() ?? [])]).toEqual([m.alpha.runDir]);
    rmSync(join(m.registryDir, 'alpha.json'));
    index(m.registryDir, cache);
    expect(cache.has(m.alpha.sailDir)).toBe(false);
    expect(cache.has(m.beta.sailDir)).toBe(true);
  });

  test('an ended run whose summary.json is replaced by a link out of the run is listed by id and problem alone', () => {
    const cache: RunCache = new Map();
    runsOf(cache);
    rmSync(join(m.alpha.runDir, 'summary.json'));
    symlinkSync(join(m.outside, 'secret.txt'), join(m.alpha.runDir, 'summary.json'));
    expect(runsOf(cache)[0]).toEqual({
      runId: GOLDEN_RUN_ID,
      summary: null,
      problem: expect.stringContaining('summary.json'),
    });
    expect(JSON.stringify(index(m.registryDir, cache))).not.toContain('SECRET');
  });

  test('with no cache every call reads every run again', () => {
    expect(runsOf()[0]?.summary).toEqual(golden('summary.json'));
    writeFileSync(join(m.alpha.runDir, 'summary.json'), '{');
    expect(runsOf()[0]?.problem).toContain('summary.json');
    writeFileSync(join(m.alpha.runDir, 'summary.json'), '{');
    expect(runItems(entryOf(m.alpha))[0]?.summary).toBeNull();
  });
});
