// sail's own `triage` workflow, end to end through the CLI on the fakes: `sail run --workflow triage` in a temporary
// repository that holds a copy of the repository's own `.sail/`, a seeded ticket at `needs-human`, a seeded run's
// summary.json in its `.sail-runs/` and a seeded `diagnose` answer.
import { expect, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_FAILED, EXIT_OK } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { patchTicket, seedHarness } from './helpers/fixture';
import { fakeTicket, writeOwnSail } from './helpers/own-sail';
import { sail } from './helpers/sail-process';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

const RUN_A = 'FAKE-1-01M0000000000000000000000A';
const RUN_B = 'FAKE-1-01M0000000000000000000000B';
const QUOTE = 'the provider answered 529 overloaded';
const USAGE = { inputTokens: 1000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 200, costUsd: 0.1 };

/** A repository with sail's own `.sail/` on the fakes, FAKE-1 started and at `needs-human`. */
function triageRepo(repo: TempRepo, cause: string): string {
  const sail = writeOwnSail(repo);
  patchTicket(sail, 'FAKE-1', { labels: ['needs-human'], state: { type: 'started', name: 'In Progress' } });
  seedHarness(sail, 'diagnose', [
    {
      outcome: 'done',
      output: { cause, evidence: [{ quote: QUOTE, from: `run ${RUN_A}, implement#1` }], nextStep: 'Take this step.' },
      messages: ['Diagnosed.'],
      turns: 3,
      usage: USAGE,
    },
  ]);
  repo.git('add', '.sail');
  repo.git('commit', '-q', '-m', 'seed');
  return sail;
}

/** Records a failed run of FAKE-1 in the runs folder, as a run that ended `stopReason` leaves it. */
function failedRun(repo: TempRepo, runId: string, stopReason: string): void {
  const dir = join(repo.dir, '.sail-runs', runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'summary.json'),
    JSON.stringify({
      schema: 'sail.summary.v1',
      runId,
      workflow: 'factory@12',
      source: { kind: 'ticket', ticketKey: 'FAKE-1' },
      status: 'failed',
      stopReason,
      calls: [{ key: 'implement#1', outcome: 'error', durationMs: 1, resultPath: '02-implement/call-1/result.json' }],
    }),
  );
  mkdirSync(join(dir, '02-implement', 'call-1'), { recursive: true });
  writeFileSync(
    join(dir, '02-implement', 'call-1', 'result.json'),
    JSON.stringify({ outcome: 'error', errors: [{ reason: 'harness', message: QUOTE }] }),
  );
}

const triage = (repo: TempRepo) => sail(repo.dir, repo.env, ['run', '--workflow', 'triage']);
const latestRun = (repo: TempRepo) => {
  const names = readdirSync(join(repo.dir, '.sail-runs')).filter((name) => name.startsWith('tick-triage-'));
  return join(repo.dir, '.sail-runs', names.sort().at(-1) as string);
};
const keysOf = (dir: string) => readJournal(dir).entries.map((entry) => entry.key);
const lastComment = (repo: TempRepo) => fakeTicket(repo.dir, 'FAKE-1').comments.at(-1)?.body ?? '';

test('a seeded transient failure is commented and requeued: label back, needs-human off, unstarted, marker requeued=true', async () => {
  await withTempRepo(async (repo) => {
    triageRepo(repo, 'transient');
    failedRun(repo, RUN_A, 'stage_error');
    const ran = await triage(repo);
    expect({ code: ran.code, stderr: ran.stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(ran.stdout).toContain('completed');
    const ticket = fakeTicket(repo.dir, 'FAKE-1');
    expect(ticket.labels).toContain('factory');
    expect(ticket.labels).not.toContain('needs-human');
    expect(ticket.state.type).toBe('unstarted');
    expect(lastComment(repo).trimEnd()).toEndWith(`<!-- sail:triage run=${RUN_A} cause=transient requeued=true -->`);
  });
}, 120_000);

test('a second stop after a later failed run is commented as already requeued once, with the labels left as they were', async () => {
  await withTempRepo(async (repo) => {
    const sail = triageRepo(repo, 'transient');
    failedRun(repo, RUN_A, 'stage_error');
    expect((await triage(repo)).code).toBe(EXIT_OK);
    failedRun(repo, RUN_B, 'stage_error');
    patchTicket(sail, 'FAKE-1', { labels: ['needs-human'], state: { type: 'started', name: 'In Progress' } });
    expect((await triage(repo)).code).toBe(EXIT_OK);
    const ticket = fakeTicket(repo.dir, 'FAKE-1');
    expect(ticket.labels).toEqual(['needs-human']);
    expect(ticket.state.type).toBe('started');
    expect(lastComment(repo)).toContain('already requeued once');
    expect(lastComment(repo).trimEnd()).toEndWith(`<!-- sail:triage run=${RUN_B} cause=transient requeued=false -->`);
  });
}, 180_000);

test('with nothing at needs-human the run completes after pick#1, with no diagnose call', async () => {
  await withTempRepo(async (repo) => {
    const sail = triageRepo(repo, 'code');
    patchTicket(sail, 'FAKE-1', { labels: ['factory'] });
    const ran = await triage(repo);
    expect({ code: ran.code, stderr: ran.stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(ran.stdout).toContain('completed');
    expect(keysOf(latestRun(repo))).toEqual(['intake#1', 'regroom#1', 'pick#1']);
  });
}, 120_000);

test('a seeded code diagnosis leaves a comment with the cause and the quote, and the ticket keeps needs-human', async () => {
  await withTempRepo(async (repo) => {
    triageRepo(repo, 'code');
    failedRun(repo, RUN_A, 'workflow_failed');
    expect((await triage(repo)).code).toBe(EXIT_OK);
    expect(keysOf(latestRun(repo))).toEqual(['intake#1', 'regroom#1', 'pick#1', 'diagnose#1', 'act#1']);
    expect(lastComment(repo)).toContain('Cause: code');
    expect(lastComment(repo)).toContain(QUOTE);
    expect(fakeTicket(repo.dir, 'FAKE-1').labels).toEqual(['needs-human']);
  });
}, 120_000);

const summaryOf = (dir: string) => JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));

test('a diagnose that ends blocked fails the run with its reason, and nothing is posted or changed', async () => {
  await withTempRepo(async (repo) => {
    const sail = triageRepo(repo, 'code');
    seedHarness(sail, 'diagnose', [{ outcome: 'blocked', reason: 'the trail is empty', messages: [], turns: 1 }]);
    repo.git('commit', '-q', '-am', 'blocked');
    failedRun(repo, RUN_A, 'stage_error');
    const ran = await triage(repo);
    expect(ran.code).toBe(EXIT_FAILED);
    const summary = summaryOf(latestRun(repo));
    expect({ status: summary.status, stopReason: summary.stopReason }).toEqual({
      status: 'failed',
      stopReason: 'workflow_failed',
    });
    expect(summary.message).toContain('diagnose blocked: the trail is empty');
    expect(keysOf(latestRun(repo))).toEqual(['intake#1', 'regroom#1', 'pick#1', 'diagnose#1']);
    const ticket = fakeTicket(repo.dir, 'FAKE-1');
    expect(ticket.labels).toEqual(['needs-human']);
    expect(ticket.comments).toEqual([]);
  });
}, 120_000);

test('an act that fails fails the run with its why, and the item is left at needs-human', async () => {
  await withTempRepo(async (repo) => {
    const sail = triageRepo(repo, 'transient');
    // The tracker knows no `factory` label, so the requeue's add-label is refused.
    const world = join(sail, 'fake', 'tickets.json');
    writeFileSync(world, JSON.stringify({ ...JSON.parse(readFileSync(world, 'utf8')), labels: ['needs-human'] }));
    repo.git('commit', '-q', '-am', 'labels');
    failedRun(repo, RUN_A, 'stage_error');
    const ran = await triage(repo);
    expect(ran.code).toBe(EXIT_FAILED);
    const summary = summaryOf(latestRun(repo));
    expect({ status: summary.status, stopReason: summary.stopReason }).toEqual({
      status: 'failed',
      stopReason: 'workflow_failed',
    });
    expect(summary.message).toContain('act: the requeue failed');
    expect(summary.calls.find((call: { key: string }) => call.key === 'act#1').outcome).toBe('failed');
    expect(fakeTicket(repo.dir, 'FAKE-1').labels).toEqual(['needs-human']);
    expect(lastComment(repo).trimEnd()).toEndWith(`<!-- sail:triage run=${RUN_A} cause=transient requeued=false -->`);
  });
}, 120_000);
