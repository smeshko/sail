// Needs attention, from the index alone (D9): failed runs, calls that ended in error, parked queue items and
// problems, across every repository in one list, each saying what it opens.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { index } from '../../../src/dashboard/files';
import { type AttentionItem, attention, identity, itemAbout } from '../../../src/dashboard/page/attention';
import {
  FAKE_2_ID,
  FAKE_3_ID,
  GOLDEN_RUN_ID,
  type Machine,
  QUEUE_WORKFLOW,
  seedFixtures,
} from '../../helpers/dashboard';

let m: Machine;
beforeEach(() => {
  m = seedFixtures();
});
afterEach(() => m.remove());

test("a running run's stalled steps add no item", () => {
  const repos = index(m.registryDir);
  const run = repos[0]?.runs.find((run) => run.runId === GOLDEN_RUN_ID);
  if (!run?.summary) throw new Error('missing fixture summary');
  run.summary.stalled = [
    { key: 'spec#1', since: '2026-10-01T12:00:00.000Z' },
    { key: 'publish#1/describe', since: '2026-10-01T12:01:00.000Z' },
  ];
  run.status = { status: 'running' };
  expect(attention(repos).filter((item) => item.runId === GOLDEN_RUN_ID)).toEqual([]);
});

const FAKE_2_MESSAGE = 'implement#1 ended in error: harness: the session ended before it submitted a result';
const PARKED = 'stage_error: implement#1 ended in error: harness: the session ended before it submitted a result';

test("attention lists one row per run: FAKE-2's failure with its error joined, FAKE-3's error, and FAKE-6 parked, and nothing of the golden run", () => {
  const items = attention(index(m.registryDir));
  expect(items).toEqual([
    {
      repo: 'alpha',
      runId: FAKE_2_ID,
      key: 'implement#1',
      kind: 'failed',
      about: 'FAKE-2',
      title: 'failed: stage_error',
      detail: `Print the version with --version · ${FAKE_2_MESSAGE} · 1 denial`,
      opens: { repo: 'alpha', runId: FAKE_2_ID, key: 'implement#1' },
    },
    {
      repo: 'beta',
      runId: FAKE_3_ID,
      key: 'implement#1',
      kind: 'error',
      about: 'FAKE-3',
      title: 'implement#1 ended in error',
      detail: '',
      opens: { repo: 'beta', runId: FAKE_3_ID, key: 'implement#1' },
    },
    {
      repo: 'beta',
      workflow: QUEUE_WORKFLOW,
      kind: 'parked',
      about: 'FAKE-6',
      title: 'parked after 2 attempts',
      detail: PARKED,
    },
  ]);
  expect(items.some((item) => item.runId === GOLDEN_RUN_ID)).toBe(false);
});

const runOf = (repos: ReturnType<typeof index>, repo: string, runId: string) =>
  repos.find((r) => r.name === repo)?.runs.find((r) => r.runId === runId);

describe('audit 2: rows say what they are (ADW-543)', () => {
  test("a run's item is about its pull request, else its ticket key, else its run id; a parked item about its key", () => {
    const repos = index(m.registryDir);
    const failed = runOf(repos, 'alpha', FAKE_2_ID);
    const errored = runOf(repos, 'beta', FAKE_3_ID);
    if (!failed?.summary || !errored?.summary) throw new Error('missing fixture summaries');
    failed.summary.source = { kind: 'pr', number: 12 } as never;
    Reflect.deleteProperty(errored.summary, 'ticket');
    Reflect.deleteProperty(errored.summary, 'source');
    Reflect.deleteProperty(errored, 'source');
    for (const view of repos.find((r) => r.name === 'beta')?.queues ?? [])
      for (const item of view.queue?.items ?? []) if (item.state === 'parked') item.dedupKey = 'pr:7';
    const abouts = attention(repos).map((item) => [item.kind, item.about]);
    expect(abouts).toEqual([
      ['failed', 'PR #12'],
      ['error', FAKE_3_ID],
      ['parked', 'PR #7'],
    ]);
    expect(itemAbout('ticket:FAKE-6')).toBe('FAKE-6');
    expect(itemAbout('tick:sweep@2026-10-01T08:30:00.000Z')).toBe('tick 08:30');
    expect(itemAbout('other')).toBe('other');
  });

  test('problems are about their repository, their run or their workflow', () => {
    const repos = index(m.registryDir);
    const beta = repos.find((r) => r.name === 'beta');
    const run = runOf(repos, 'beta', FAKE_3_ID);
    if (!beta || !run) throw new Error('missing beta');
    beta.problem = 'gone';
    run.problem = 'unreadable';
    const view = beta.queues[0];
    if (view) view.problem = 'bad queue';
    const problems = attention(repos).filter((item) => item.kind === 'problem');
    expect(problems.map((item) => [item.title, item.about])).toEqual([
      ['repository', 'beta'],
      ['run', 'FAKE-3'],
      ['queue', QUEUE_WORKFLOW],
    ]);
  });
});

test('a run with denials and no failure or error adds no item, and denials only join a row that exists', () => {
  const repos = index(m.registryDir);
  const calls = runOf(repos, 'alpha', FAKE_2_ID)?.summary?.calls ?? [];
  expect(calls.map((call) => [call.key, call.denials])).toEqual([
    ['intake#1', undefined],
    ['spec#1', 0],
    ['implement#1', 1],
  ]);
  const failed = runOf(repos, 'alpha', FAKE_2_ID)?.summary;
  if (!failed) throw new Error('missing fixture summary');
  failed.totals.denials = 5;
  const items = attention(repos);
  expect(items).toHaveLength(3);
  expect(items[0]?.detail.endsWith(' · 5 denials')).toBe(true);
  const golden = runOf(repos, 'alpha', GOLDEN_RUN_ID)?.summary;
  if (!golden) throw new Error('missing golden summary');
  golden.totals.denials = 3;
  for (const call of golden.calls) call.denials = 3;
  expect(attention(repos)).toHaveLength(3);
});

test("the row's denial count is the run's total, though no call entry carries those denials", () => {
  const repos = index(m.registryDir);
  const failed = runOf(repos, 'alpha', FAKE_2_ID)?.summary;
  if (!failed) throw new Error('missing fixture summary');
  for (const call of failed.calls) Reflect.deleteProperty(call, 'denials');
  failed.totals.denials = 3;
  const row = attention(repos).find((item) => item.runId === FAKE_2_ID);
  expect(row?.detail.endsWith(' · 3 denials')).toBe(true);
});

test('a failed run with two calls in error is one item opening the last, naming the other', () => {
  const repos = index(m.registryDir);
  for (const call of runOf(repos, 'alpha', FAKE_2_ID)?.summary?.calls ?? [])
    if (call.key === 'spec#1') call.outcome = 'error';
  const items = attention(repos).filter((item) => item.runId === FAKE_2_ID);
  expect(items).toHaveLength(1);
  expect(items[0]?.key).toBe('implement#1');
  expect(items[0]?.opens?.key).toBe('implement#1');
  expect(items[0]?.detail).toContain('also in error: spec#1');
});

test('a run that is not failed with two calls in error is one error item opening its last', () => {
  const repos = index(m.registryDir);
  const calls = runOf(repos, 'beta', FAKE_3_ID)?.summary?.calls ?? [];
  const earlier = calls.find((call) => call.key !== 'implement#1');
  if (!earlier) throw new Error('missing earlier call');
  earlier.outcome = 'error';
  earlier.summary = 'earlier trouble';
  for (const call of calls) if (call.key === 'implement#1') call.summary = 'boom';
  const items = attention(repos).filter((item) => item.runId === FAKE_3_ID);
  expect(items).toEqual([
    {
      repo: 'beta',
      runId: FAKE_3_ID,
      key: 'implement#1',
      kind: 'error',
      about: 'FAKE-3',
      title: 'implement#1 ended in error',
      detail: `boom · also in error: ${earlier.key}`,
      opens: { repo: 'beta', runId: FAKE_3_ID, key: 'implement#1' },
    },
  ]);
});

test('a failed run with no call in error is one item with no key, opening the run alone', () => {
  const repos = index(m.registryDir);
  for (const call of runOf(repos, 'alpha', FAKE_2_ID)?.summary?.calls ?? []) {
    call.outcome = 'done';
    call.denials = 0;
  }
  const items = attention(repos).filter((item) => item.runId === FAKE_2_ID);
  expect(items).toHaveLength(1);
  expect(items[0]?.kind).toBe('failed');
  expect('key' in (items[0] ?? {})).toBe(false);
  expect(items[0]?.opens).toEqual({ repo: 'alpha', runId: FAKE_2_ID });
});

test("the joined item's identity changes when another call errors, and is equal across two reads", () => {
  const repos = index(m.registryDir);
  const before = identity(attention(repos)[0] as AttentionItem);
  expect(identity(attention(repos)[0] as AttentionItem)).toBe(before);
  for (const call of runOf(repos, 'alpha', FAKE_2_ID)?.summary?.calls ?? [])
    if (call.key === 'spec#1') call.outcome = 'error';
  expect(identity(attention(repos)[0] as AttentionItem)).not.toBe(before);
});

test("a failed run without a message keeps the ticket's title and its denials as its detail, led by its key", () => {
  const repos = index(m.registryDir);
  const failed = runOf(repos, 'alpha', FAKE_2_ID)?.summary;
  if (failed) Reflect.deleteProperty(failed, 'message');
  const details = attention(repos)
    .filter((item) => item.kind === 'failed')
    .map((item) => `${item.about}: ${item.detail}`);
  expect(details).toEqual(['FAKE-2: Print the version with --version · 1 denial']);
});

test('the attention item of a handed-over failed run carries its hand-over, and a failed run without one has no key', () => {
  const repos = index(m.registryDir);
  const failed = () => attention(repos).find((item) => item.kind === 'failed');
  expect(failed()).not.toHaveProperty('handOver');
  const summary = runOf(repos, 'alpha', FAKE_2_ID)?.summary;
  if (summary) summary.handOver = { reason: 'gate files', nextStep: 'merge it' };
  expect(failed()?.handOver).toEqual({ reason: 'gate files', nextStep: 'merge it' });
});

test('a suspended run adds no item', () => {
  const repos = index(m.registryDir);
  const suspended = repos.find((r) => r.name === 'beta')?.runs.find((r) => r.runId === FAKE_3_ID);
  expect(suspended?.status?.status).toBe('suspended');
  expect(attention(repos).filter((item) => item.runId === FAKE_3_ID && item.key === undefined)).toEqual([]);
});

test('a failed run without a ticket has its message alone as its detail', () => {
  const repos = index(m.registryDir);
  const failed = repos.find((r) => r.name === 'alpha')?.runs.find((r) => r.runId === FAKE_2_ID)?.summary;
  if (failed) Reflect.deleteProperty(failed, 'ticket');
  const details = attention(repos)
    .filter((item) => item.kind === 'failed')
    .map((item) => item.detail);
  expect(details).toEqual([`${FAKE_2_MESSAGE} · 1 denial`]);
});

test("without beta's queue/ the parked item is gone, and the rest stays", () => {
  rmSync(join(m.beta.clone, '.sail-runs', 'queue'), { recursive: true });
  expect(attention(index(m.registryDir)).map((item) => `${item.repo} ${item.kind}`)).toEqual([
    'alpha failed',
    'beta error',
  ]);
});

test('a repository whose .sail/ is gone is a problem, after what else it needs, and opens nothing', () => {
  rmSync(m.beta.sailDir, { recursive: true });
  const beta = attention(index(m.registryDir)).filter((item) => item.repo === 'beta');
  expect(beta.map((item) => [item.kind, item.title, item.opens])).toEqual([['problem', 'repository', undefined]]);
  expect(beta[0]?.detail).toContain('no longer exists');
});

test('an item has one identity, equal for equal items and different when any one of its eight fields differs', () => {
  const base: AttentionItem = {
    repo: 'alpha',
    runId: 'r1',
    key: 'implement#1',
    workflow: 'w',
    kind: 'error',
    about: 'ADW-1',
    title: 'implement#1 ended in error',
    detail: 'boom',
  };
  expect(identity({ ...base })).toBe(identity(base));
  expect(identity({ ...base, opens: { repo: 'alpha', runId: 'r1' } })).toBe(identity(base));
  const changed: Partial<AttentionItem>[] = [
    { repo: 'beta' },
    { kind: 'failed' },
    { runId: 'r2' },
    { key: 'tests#1' },
    { workflow: 'x' },
    { about: 'ADW-2' },
    { title: 'parked after 3 attempts' },
    { detail: 'bang' },
  ];
  const ids = [base, ...changed.map((change) => ({ ...base, ...change }))].map(identity);
  expect(new Set(ids).size).toBe(9);
  const { runId: _runId, ...noRun } = base;
  expect(identity(noRun)).not.toBe(identity(base));
  expect(identity({ ...base, detail: 'a · b', title: 'c' })).not.toBe(
    identity({ ...base, detail: 'b', title: 'c · a' }),
  );
});
