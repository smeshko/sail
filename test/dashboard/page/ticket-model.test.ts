// The ticket view's model: a ticket's runs oldest first, their totals and where the ticket stands, over the view
// fixture's four runs.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { index } from '../../../src/dashboard/files';
import { type ListRepo, listRepos } from '../../../src/dashboard/page/index-model';
import { parseTicketId, ticketId, ticketView } from '../../../src/dashboard/page/ticket-model';
import { type DenseMachine, seedTicket, TICKET_KEY, TICKET_RUNS } from '../../helpers/dashboard';

let machine: DenseMachine;
beforeEach(() => {
  machine = seedTicket();
});
afterEach(() => machine.remove());

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const repos = (): ListRepo[] => listRepos(index(machine.registryDir), NOW);
const ID = ticketId('ticket', TICKET_KEY);

test('the fixture ticket lists its four runs oldest first, costs 4.4 and lasts 3410000 ms, and is merged', () => {
  const model = ticketView(repos(), ID);
  expect(model?.runs.map((run) => run.runId)).toEqual([...TICKET_RUNS]);
  expect(Math.round((model?.costUsd ?? 0) * 100) / 100).toBe(4.4);
  expect(model?.durationMs).toBe(3_410_000);
  expect(model?.standing).toEqual({ merged: true });
  expect([model?.repo, model?.ticketKey, model?.title]).toEqual([
    'ticket',
    TICKET_KEY,
    'Greet in the reader’s language when LANG is set',
  ]);
});

test('with the merged run left out, the ticket stands at the latest run: its workflow, status, stop reason and message', () => {
  const left = repos().map((repo) => ({ ...repo, runs: repo.runs.filter((run) => run.runId !== TICKET_RUNS[3]) }));
  expect(ticketView(left, ID)?.standing).toEqual({
    workflow: 'review',
    status: 'failed',
    stopReason: 'workflow_failed',
    message: 'handed back: tests failed',
  });
});

test('a run with no summary is listed and adds 0 to both totals, and runs of no ticket or another repository are left out', () => {
  const all = repos();
  const [repo] = all;
  if (repo === undefined) throw new Error('no repository');
  const [first, ...rest] = repo.runs.filter((run) => run.runId !== TICKET_RUNS[0]);
  const bare = repo.runs.find((run) => run.runId === TICKET_RUNS[0]);
  if (bare === undefined || first === undefined) throw new Error('no run');
  const { costUsd: _c, durationMs: _d, ...noSummary } = bare;
  const { ofTicket: _o, ...unticketed } = { ...first, runId: 'stray' };
  const other = { ...repo, name: 'other', runs: [{ ...first, runId: 'elsewhere' }] };
  const model = ticketView([{ ...repo, runs: [noSummary, first, ...rest, unticketed] }, other], ID);
  expect(model?.runs.map((run) => run.runId)).toEqual([...TICKET_RUNS]);
  expect(Math.round((model?.costUsd ?? 0) * 100) / 100).toBe(4);
  expect(model?.durationMs).toBe(3_410_000 - 252_000);
});

test('a ticket no run has, or a repository not listed, is undefined', () => {
  expect(ticketView(repos(), ticketId('ticket', 'FAKE-1'))).toBeUndefined();
  expect(ticketView(repos(), ticketId('nowhere', TICKET_KEY))).toBeUndefined();
  expect(ticketView(repos(), 'no-slash')).toBeUndefined();
});

test('a ticket id splits at its last slash', () => {
  expect(parseTicketId('a/b/FAKE-1')).toEqual({ repo: 'a/b', ticketKey: 'FAKE-1' });
  expect(parseTicketId('a/')).toBeUndefined();
  expect(ticketId('a/b', 'FAKE-1')).toBe('a/b/FAKE-1');
});

test('a run with no start time comes after the others, and equal start times are ordered by run id', () => {
  const [repo] = repos();
  if (repo === undefined) throw new Error('no repository');
  const [a, b, c, d] = repo.runs.slice().sort((x, y) => (x.runId < y.runId ? -1 : 1));
  if (!a || !b || !c || !d) throw new Error('no runs');
  const same = '2026-09-30T09:00:00.000Z';
  const { startedAt: _s, ...undated } = a;
  const runs = [
    undated,
    { ...d, startedAt: same },
    { ...c, startedAt: same },
    { ...b, startedAt: '2026-09-29T00:00:00.000Z' },
  ];
  expect(ticketView([{ ...repo, runs }], ID)?.runs.map((run) => run.runId)).toEqual([
    b.runId,
    c.runId,
    d.runId,
    a.runId,
  ]);
});
