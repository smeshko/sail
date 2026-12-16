// sail's own `groom` workflow and its ticket route, end to end through the CLI on the fakes: Jev's answer names it, else
// the judge, else the catch-all; a route with no plan ends at act with its labels, and the comment says which and why.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { patchTicket, seedHarness } from './helpers/fixture';
import { fakeTicket, onlyRun, writeGroomRepo } from './helpers/groom-fixture';
import { runCaptured } from './helpers/run-captured';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

const RUN = ['FAKE-2', '--workflow', 'groom'];

/** A groom repository whose judge asks no question, whose Jev answers the chore criterion `chore` (or has no Jev). */
function routedRepo(
  repo: TempRepo,
  chore: number | false,
  route?: { route: string; reason: string },
  labels?: string[],
  hotfix = 0.1,
): string {
  const seed = JSON.parse(readFileSync(join(import.meta.dir, '..', '.sail', 'fake', 'jev.json'), 'utf8')) as {
    answers: Record<string, unknown>;
  };
  if (chore !== false) seed.answers['ticket-route:chore'] = { type: 'noul', noul: chore };
  if (chore !== false) seed.answers['ticket-route:hotfix'] = { type: 'noul', noul: hotfix };
  const sailDir = writeGroomRepo(repo, { jev: chore === false ? false : seed });
  const path = join(sailDir, 'fake', 'harness.json');
  const [answer] = JSON.parse(readFileSync(path, 'utf8')).decide;
  answer.output.questions = [];
  if (route !== undefined) answer.output.route = route;
  seedHarness(sailDir, 'decide', [answer]);
  if (labels !== undefined) patchTicket(sailDir, 'FAKE-2', { labels });
  repo.git('add', '.sail/fake');
  repo.git('commit', '-q', '-m', 'seed');
  return sailDir;
}

const keysOf = (dir: string) => readJournal(dir).entries.map((entry) => entry.key);
const lastComment = (repoDir: string) => fakeTicket(repoDir, 'FAKE-2').comments.at(-1)?.body ?? '';
const attachments = (repoDir: string) => (fakeTicket(repoDir, 'FAKE-2').attachments as unknown[]).length;

async function groom(repo: TempRepo): Promise<string> {
  const { code, stderr } = await runCaptured(RUN, repo.dir, { env: repo.env });
  expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
  return onlyRun(repo.dir);
}

test('a clear yes for the chore criterion runs no plan and no overlap, and labels the ticket chore alone', async () => {
  await withTempRepo(async (repo) => {
    routedRepo(repo, 0.95);
    const dir = await groom(repo);
    const keys = keysOf(dir);
    expect(keys).toContain('ticket-route#1');
    expect(keys).not.toContain('plan#1');
    expect(keys).not.toContain('overlap#1');
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['chore']);
    expect(attachments(repo.dir)).toBe(0);
    const act = readJournal(dir).entries.find((entry) => entry.key === 'act#1');
    expect(act?.output).toMatchObject({ labelled: ['chore'], attached: null });
  });
}, 120_000);

test('a clear yes for hotfix routes the ticket there with no plan', async () => {
  await withTempRepo(async (repo) => {
    routedRepo(repo, 0.1, undefined, undefined, 0.95);
    const dir = await groom(repo);
    const keys = keysOf(dir);
    expect(keys).not.toContain('plan#1');
    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    expect(ticket.labels).toEqual(['hotfix']);
    expect(attachments(repo.dir)).toBe(0);
    const comment = lastComment(repo.dir);
    expect(comment).toContain('## Ticket route');
    expect(comment).toContain('`hotfix`, named by Jev (0.95): Does the ticket report a bug in one named place');
  });
}, 120_000);

test('a clear yes for chore still routes to chore whatever the hotfix answer', async () => {
  await withTempRepo(async (repo) => {
    routedRepo(repo, 0.95, undefined, undefined, 0.95);
    await groom(repo);
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['chore']);
  });
}, 120_000);

test('the comment of a chore names the ticket route, who named it with its answer, and the reason', async () => {
  await withTempRepo(async (repo) => {
    routedRepo(repo, 0.95);
    await groom(repo);
    const comment = lastComment(repo.dir);
    expect(comment).toContain('## Ticket route');
    expect(comment).toContain('`chore`, named by Jev (0.95): Does the ticket ask only for changes to Markdown docs');
    expect(comment).toContain('Labelled `chore`.');
    expect(comment.indexOf('## Ticket route')).toBeLessThan(comment.indexOf('## Actions'));
  });
}, 120_000);

test('a clear no plans the ticket as before, and its comment names factory', async () => {
  await withTempRepo(async (repo) => {
    routedRepo(repo, 0.1);
    const dir = await groom(repo);
    expect(keysOf(dir)).toContain('plan#1');
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['planned', 'factory']);
    const comment = lastComment(repo.dir);
    expect(comment).toContain('## Ticket route');
    expect(comment).toContain('`factory`, named by Jev: Jev answered a clear no to every criterion');
  });
}, 120_000);

test('an answer that is not clear leaves the ticket route to the judge, who names chore', async () => {
  await withTempRepo(async (repo) => {
    routedRepo(repo, 0.5, { route: 'chore', reason: 'only README.md changes' });
    const dir = await groom(repo);
    const call = readJournal(dir).entries.find((entry) => entry.key === 'ticket-route#1');
    expect(call?.output).toMatchObject({ route: null });
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['chore']);
    expect(lastComment(repo.dir)).toContain('`chore`, named by the judge: only README.md changes');
  });
}, 120_000);

test('an answer that is not clear, with no route from the judge or one it invented, plans the ticket as factory', async () => {
  for (const route of [undefined, { route: 'express', reason: 'quick' }]) {
    await withTempRepo(async (repo) => {
      routedRepo(repo, 0.5, route);
      await groom(repo);
      expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['planned', 'factory']);
      expect(lastComment(repo.dir)).toContain('`factory`: neither Jev nor the judge named a ticket route');
    });
  }
}, 240_000);

test('with no Jev, the judge names chore', async () => {
  await withTempRepo(async (repo) => {
    routedRepo(repo, false, { route: 'chore', reason: 'prose only' });
    await groom(repo);
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['chore']);
  });
}, 120_000);

test('a regroomed ticket drops the labels of the other routes: factory off for a chore, chore off for a plan', async () => {
  await withTempRepo(async (repo) => {
    routedRepo(repo, 0.95, undefined, ['groom', 'planned', 'factory']);
    await groom(repo);
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['chore']);
  });
  await withTempRepo(async (repo) => {
    routedRepo(repo, 0.1, undefined, ['groom', 'chore']);
    await groom(repo);
    const labels = fakeTicket(repo.dir, 'FAKE-2').labels;
    expect(labels).toContain('planned');
    expect(labels).toContain('factory');
    expect(labels).not.toContain('chore');
  });
}, 240_000);

test('a ticket with a confirmed open question is open-questions, with no ticket route in its comment', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = routedRepo(repo, 0.95);
    const path = join(sailDir, 'fake', 'harness.json');
    const seeds = JSON.parse(readFileSync(path, 'utf8'));
    const committed = JSON.parse(readFileSync(join(import.meta.dir, '..', '.sail', 'fake', 'harness.json'), 'utf8'));
    seeds.decide[0].output.questions = committed.decide[0].output.questions;
    writeFileSync(path, JSON.stringify(seeds));
    repo.git('add', '.sail/fake');
    repo.git('commit', '-q', '-m', 'ask');
    await groom(repo);
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['open-questions']);
    expect(lastComment(repo.dir)).not.toContain('## Ticket route');
  });
}, 120_000);

test("the judge's input holds the criteria and Jev's answers as routes.json", async () => {
  await withTempRepo(async (repo) => {
    routedRepo(repo, 0.5);
    const dir = await groom(repo);
    const call = readdirSync(dir).find((name) => name.endsWith('decide') || name.includes('decide'));
    const routes = JSON.parse(readFileSync(join(dir, call as string, 'call-1', 'in', 'routes.json'), 'utf8'));
    expect(routes.routes.map((each: { route: string }) => each.route)).toEqual(['chore', 'hotfix', 'factory']);
    expect(routes.answers).toEqual([
      { id: 'ticket-route:chore', yes: 0.5 },
      { id: 'ticket-route:hotfix', yes: 0.1 },
    ]);
    expect(routes.route).toBeNull();
  });
}, 120_000);

/** Changes the judge's seeded answer in a routed repository, and commits it. */
function reseedDecide(repo: TempRepo, sailDir: string, change: (output: Record<string, unknown>) => void): void {
  const path = join(sailDir, 'fake', 'harness.json');
  const seeds = JSON.parse(readFileSync(path, 'utf8'));
  change(seeds.decide[0].output);
  writeFileSync(path, JSON.stringify(seeds));
  repo.git('add', '.sail/fake');
  repo.git('commit', '-q', '-m', 'reseed decide');
}

test('a chore ticket groom rules manual loses chore and ends labelled manual alone', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = routedRepo(repo, 0.1, undefined, ['groom', 'chore']);
    reseedDecide(repo, sailDir, (output) => {
      output.actions = [{ kind: 'manual', reason: 'a person walks through it' }];
    });
    await groom(repo);
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['manual']);
  });
}, 120_000);

test('a chore ticket groomed again to open questions or a cancel loses chore, so the chore watch never takes it', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = routedRepo(repo, 0.95, undefined, ['groom', 'chore']);
    const committed = JSON.parse(readFileSync(join(import.meta.dir, '..', '.sail', 'fake', 'harness.json'), 'utf8'));
    reseedDecide(repo, sailDir, (output) => {
      output.questions = committed.decide[0].output.questions;
    });
    await groom(repo);
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['open-questions']);
  });
  await withTempRepo(async (repo) => {
    const sailDir = routedRepo(repo, 0.95, undefined, ['groom', 'chore']);
    const path = join(sailDir, 'fake', 'harness.json');
    const seeds = JSON.parse(readFileSync(path, 'utf8'));
    Object.assign(seeds.worth[0].output, { verdict: 'cancel', confidence: 0.6 });
    writeFileSync(path, JSON.stringify(seeds));
    reseedDecide(repo, sailDir, (output) => {
      output.actions = [{ kind: 'cancel', reason: 'already done' }];
    });
    await groom(repo);
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['groomed']);
  });
}, 240_000);

test('a ticket the chore workflow handed over before is not routed chore again, even on a clear yes: a clear no to hotfix sends it to the factory', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = routedRepo(repo, 0.95, { route: 'chore', reason: 'prose only' }, ['groom']);
    const handOver = [
      '## sail chore',
      '',
      'The run stopped: not a chore: the branch changed src/a.ts: groom it again for the factory',
      '',
      'sail run chore-1 handed this ticket over.',
    ].join('\n');
    patchTicket(sailDir, 'FAKE-2', {
      comments: [{ author: 'sail', body: handOver, createdAt: '2026-10-02T09:00:00.000Z' }],
    });
    repo.git('add', '.sail/fake');
    repo.git('commit', '-q', '-m', 'handed over');
    const dir = await groom(repo);
    const call = readJournal(dir).entries.find((entry) => entry.key === 'ticket-route#1');
    expect(call?.output).toMatchObject({
      note: 'chore handed this ticket over before',
      route: { route: 'factory' },
      answers: [{ id: 'ticket-route:hotfix', yes: 0.1 }],
    });
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['planned', 'factory']);
  });
}, 120_000);
