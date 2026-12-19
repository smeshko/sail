// sail's own `groom` workflow and a ticket an open prerequisite blocks, end to end through the CLI on the fakes: the
// ticket is judged, but its plan waits until every prerequisite is done.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { patchTicket, seedHarness } from './helpers/fixture';
import { fakeTicket, onlyRun, writeGroomRepo } from './helpers/groom-fixture';
import { runCaptured } from './helpers/run-captured';
import { sail } from './helpers/sail-process';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

const RUN = ['FAKE-2', '--workflow', 'groom'];

/** A groom repository whose judge asks no question and whose Jev routes FAKE-2 to `factory`, blocked by FAKE-1. */
function blockedRepo(repo: TempRepo, prerequisite: Record<string, unknown>): string {
  const seed = JSON.parse(readFileSync(join(import.meta.dir, '..', '.sail', 'fake', 'jev.json'), 'utf8')) as {
    answers: Record<string, unknown>;
  };
  seed.answers['ticket-route:chore'] = { type: 'noul', noul: 0.1 };
  seed.answers['ticket-route:hotfix'] = { type: 'noul', noul: 0.1 };
  const sailDir = writeGroomRepo(repo, { jev: seed });
  const path = join(sailDir, 'fake', 'harness.json');
  const [answer] = JSON.parse(readFileSync(path, 'utf8')).decide;
  answer.output.questions = [];
  seedHarness(sailDir, 'decide', [answer]);
  patchTicket(sailDir, 'FAKE-2', { prerequisites: ['FAKE-1'] });
  patchTicket(sailDir, 'FAKE-1', prerequisite);
  repo.git('add', '.sail/fake');
  repo.git('commit', '-q', '-m', 'seed');
  return sailDir;
}

const keysOf = (dir: string) => readJournal(dir).entries.map((entry) => entry.key);
const attachments = (repoDir: string) => (fakeTicket(repoDir, 'FAKE-2').attachments as unknown[]).length;

async function groom(repo: TempRepo): Promise<string> {
  const { code, stderr } = await runCaptured(RUN, repo.dir, { env: repo.env });
  expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
  return onlyRun(repo.dir);
}

test('a ticket an open prerequisite blocks is judged, then ends groomed with no plan and a comment naming the prerequisite', async () => {
  await withTempRepo(async (repo) => {
    blockedRepo(repo, { state: { type: 'unstarted', name: 'Todo' } });
    const dir = await groom(repo);
    const keys = keysOf(dir);
    expect(keys).toContain('ticket-route#1');
    expect(keys).toContain('decide#1');
    expect(keys).toContain('act#1');
    expect(keys).not.toContain('plan#1');
    expect(keys).not.toContain('overlap#1');
    const intake = readJournal(dir).entries.find((entry) => entry.key === 'intake#1');
    expect(intake?.output).toMatchObject({ waitingOn: ['FAKE-1'] });
    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    expect(ticket.labels).toEqual(['groomed']);
    expect(attachments(repo.dir)).toBe(0);
    const comment = ticket.comments.at(-1)?.body ?? '';
    expect(comment).toContain('## Waits on');
    expect(comment).toContain('FAKE-1');
    expect(comment).toContain('<!-- sail:groom-waits FAKE-1 -->');
  });
}, 120_000);

test('a ticket whose prerequisite is completed is planned as before', async () => {
  await withTempRepo(async (repo) => {
    blockedRepo(repo, { state: { type: 'completed', name: 'Done' } });
    const dir = await groom(repo);
    expect(keysOf(dir)).toContain('plan#1');
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['planned', 'factory']);
    expect(attachments(repo.dir)).toBe(1);
  });
}, 120_000);

test('a ticket whose prerequisite is canceled is planned as before', async () => {
  await withTempRepo(async (repo) => {
    blockedRepo(repo, { state: { type: 'canceled', name: 'Canceled' } });
    await groom(repo);
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['planned', 'factory']);
    expect(attachments(repo.dir)).toBe(1);
  });
}, 120_000);

test('a ticket decide makes blocked by an open ticket in the same run ends groomed with no plan, naming it', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = blockedRepo(repo, { state: { type: 'unstarted', name: 'Todo' } });
    patchTicket(sailDir, 'FAKE-2', { prerequisites: [] });
    const [answer] = JSON.parse(readFileSync(join(sailDir, 'fake', 'harness.json'), 'utf8')).decide;
    answer.output.actions = [{ kind: 'blocked_by', to: 'FAKE-1' }];
    seedHarness(sailDir, 'decide', [answer]);
    repo.git('add', '.sail/fake');
    repo.git('commit', '-q', '-m', 'blocked by decide');
    const dir = await groom(repo);
    const intake = readJournal(dir).entries.find((entry) => entry.key === 'intake#1');
    expect(intake?.output).toMatchObject({ waitingOn: [] });
    expect(keysOf(dir)).not.toContain('plan#1');
    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    expect(ticket.labels).toEqual(['groomed']);
    expect(attachments(repo.dir)).toBe(0);
    const comment = ticket.comments.at(-1)?.body ?? '';
    expect(comment).toContain('## Waits on');
    expect(comment).toContain('<!-- sail:groom-waits FAKE-1 -->');
  });
}, 120_000);

const triage = (repo: TempRepo) => sail(repo.dir, repo.env, ['run', '--workflow', 'triage']);
const triageRuns = (repo: TempRepo) =>
  readdirSync(join(repo.dir, '.sail-runs'))
    .filter((name) => name.startsWith('tick-triage-'))
    .sort()
    .map((name) => join(repo.dir, '.sail-runs', name));
const regroomed = (dir: string) => readJournal(dir).entries.find((entry) => entry.key === 'regroom#1')?.output;

test('triage leaves a held ticket whose prerequisite is open, gives groom back once it is done, and groom then plans it', async () => {
  await withTempRepo(async (repo) => {
    blockedRepo(repo, { state: { type: 'unstarted', name: 'Todo' } });
    await groom(repo);
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['groomed']);

    const waiting = await triage(repo);
    expect({ code: waiting.code, stderr: waiting.stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['groomed']);
    expect(regroomed(triageRuns(repo).at(-1) as string)).toEqual({ regroomed: [], waiting: ['FAKE-2'], skipped: [] });

    const done = await sail(repo.dir, repo.env, ['port', 'ticket-source', 'update', 'FAKE-1', '--state', 'done']);
    expect(done.code).toBe(EXIT_OK);
    const comments = fakeTicket(repo.dir, 'FAKE-2').comments.length;
    const back = await triage(repo);
    expect({ code: back.code, stderr: back.stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    const held = fakeTicket(repo.dir, 'FAKE-2');
    expect(held.labels).toContain('groom');
    expect(held.labels).not.toContain('groomed');
    expect(held.comments.length).toBe(comments + 1);
    expect(held.comments.at(-1)?.body).toContain('FAKE-1');
    expect(regroomed(triageRuns(repo).at(-1) as string)).toEqual({ regroomed: ['FAKE-2'], waiting: [], skipped: [] });

    // Another tick finds nothing held, so the comment is not doubled.
    await triage(repo);
    expect(fakeTicket(repo.dir, 'FAKE-2').comments.length).toBe(comments + 1);

    // A run of its own process: one process starts one in-process run.
    const again = await sail(repo.dir, repo.env, RUN);
    expect({ code: again.code, stderr: again.stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['planned', 'factory']);
    expect(attachments(repo.dir)).toBe(1);
  });
}, 300_000);

test('triage never gives back a groomed ticket whose latest groom comment holds no marker', async () => {
  await withTempRepo(async (repo) => {
    const dir = blockedRepo(repo, { state: { type: 'completed', name: 'Done' } });
    patchTicket(dir, 'FAKE-2', {
      labels: ['groomed'],
      comments: [
        {
          author: 'sail',
          body: 'Report.\n\nsail run R1 groomed this ticket.\n',
          createdAt: '2026-10-01T09:00:00.000Z',
        },
      ],
    });
    const ran = await triage(repo);
    expect({ code: ran.code, stderr: ran.stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['groomed']);
    expect(regroomed(triageRuns(repo).at(-1) as string)).toEqual({ regroomed: [], waiting: [], skipped: [] });
  });
}, 120_000);
