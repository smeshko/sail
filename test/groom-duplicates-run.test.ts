// sail's own `groom` workflow, end to end through the CLI on the fakes: `sail FAKE-2 --workflow groom` in a temporary
// repository that holds a copy of the repository's own `.sail/`, its ports all fake (.sail/fake/*.json). The other parts are
// `test/groom-*-run.test.ts`, which share `test/helpers/groom-fixture.ts`.
// This part covers the Jev ranking of the other open tickets, and a missing or failing Jev.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK } from '../src/cli/exit-codes';
import { readStatus } from '../src/engine/run-dir';
import { readEvents } from '../src/events/consumers/ndjson';
import { edit } from './helpers/fixture';
import {
  duplicatesCall,
  GROOM_RUN,
  lastComment,
  onlyRun,
  ranked,
  seeded,
  seedNouls,
  seedTickets,
  writeGroomRepo,
} from './helpers/groom-fixture';
import { runCaptured } from './helpers/run-captured';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

/** Adds open tickets FAKE-<n>, copies of FAKE-1, to the fake's seed. */
function seedOthers(sailDir: string, numbers: number[]): void {
  seedTickets(sailDir, (tickets) => {
    for (const n of numbers) tickets.push({ ...structuredClone(seeded(tickets, 'FAKE-1')), ticketKey: `FAKE-${n}` });
  });
}

test('groom ranks the open tickets by Jev score, highest first, and journals duplicates as a script call', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    seedOthers(sailDir, [3, 4]);
    seedNouls(sailDir, { 'FAKE-1': 0.2, 'FAKE-3': 0.6, 'FAKE-4': 0.31 });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    const dir = onlyRun(repo.dir);
    expect(ranked(repo.dir)).toEqual(['FAKE-3 0.6', 'FAKE-4 0.31', 'FAKE-1 0.2']);
    expect(
      (duplicatesCall(dir).output as { candidates: { why: string }[] }).candidates.map((each) => each.why),
    ).toEqual([
      'ranked 1 of 3 by Jev, score 0.60',
      'ranked 2 of 3 by Jev, score 0.31',
      'ranked 3 of 3 by Jev, score 0.20',
    ]);
    const events = readEvents(dir) as { type: string; key?: string; code?: number; outcome?: string }[];
    expect(events.filter((event) => event.type === 'jev:asked' && event.key === 'duplicates#1')).toHaveLength(1);
    expect(events.find((event) => event.type === 'script:exit' && event.key === 'duplicates#1')).toMatchObject({
      code: 0,
      outcome: 'passed',
    });
  });
}, 120_000);

test('groom keeps a ticket Jev scores at 0.05 and drops one at 0.04', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    seedOthers(sailDir, [3, 4]);
    seedNouls(sailDir, { 'FAKE-1': 0.6, 'FAKE-3': 0.05, 'FAKE-4': 0.04 });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(ranked(repo.dir)).toEqual(['FAKE-1 0.6', 'FAKE-3 0.05']);
  });
}, 120_000);

test('groom names the top three of four tickets over the floor', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    seedOthers(sailDir, [3, 4, 5]);
    seedNouls(sailDir, { 'FAKE-1': 0.6, 'FAKE-3': 0.5, 'FAKE-4': 0.4, 'FAKE-5': 0.3 });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(ranked(repo.dir)).toEqual(['FAKE-1 0.6', 'FAKE-3 0.5', 'FAKE-4 0.4']);
  });
}, 120_000);

test("groom's duplicates check ranks a started ticket among the others", async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    edit(
      sailDir,
      'fake/tickets.json',
      '"type": "unstarted",\n        "name": "Todo"',
      '"type": "started",\n        "name": "In Progress"',
    );
    repo.git('commit', '-am', 'FAKE-1 is started');
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(ranked(repo.dir)).toEqual(['FAKE-1 0.6']);
  });
}, 120_000);

/** Runs groom with no way to ask Jev, or with the seed `jev`, and checks it completed with the check unrun. */
async function groomWithoutJev(repo: TempRepo, jev: false | object, reason: string): Promise<void> {
  writeGroomRepo(repo, { jev });
  const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
  expect(code).toBe(EXIT_OK);
  expect(stderr).not.toContain('Error');
  const dir = onlyRun(repo.dir);
  expect(readStatus(dir)).toEqual({ status: 'completed' });
  expect(duplicatesCall(dir).output).toEqual({ candidates: [], unchecked: expect.stringContaining(reason) });
  expect(lastComment(repo.dir)).toContain('## Duplicates');
  const decided = JSON.parse(
    readFileSync(
      join(dir, readdirSync(dir).find((name) => name.endsWith('-decide')) ?? 'x', 'call-1', 'in', 'findings.json'),
      'utf8',
    ),
  );
  expect(decided.duplicates.unchecked).toContain(reason);
}

test('with no Jev adapter, groom completes and its duplicates check says it could not ask', async () => {
  await withTempRepo(async (repo) => {
    await groomWithoutJev(repo, false, '');
  });
}, 120_000);

test('with a Jev that answers 500, groom completes and its duplicates check says why', async () => {
  await withTempRepo(async (repo) => {
    await groomWithoutJev(repo, { error: { status: 500, detail: 'down' } }, '500');
  });
}, 120_000);

test("decide's findings carry the duplicates output, and its prompt calls the candidates a ranking", async () => {
  await withTempRepo(async (repo) => {
    writeGroomRepo(repo);
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    const dir = onlyRun(repo.dir);
    const call = join(dir, readdirSync(dir).find((name) => name.endsWith('-decide')) ?? 'missing-decide', 'call-1');
    expect(JSON.parse(readFileSync(join(call, 'in', 'findings.json'), 'utf8')).duplicates).toEqual(
      duplicatesCall(dir).output,
    );
    const prompt = readFileSync(join(call, 'prompt.md'), 'utf8');
    expect(prompt).toContain('a ranking to check, not a verdict');
    expect(prompt).toContain('unchecked');
  });
}, 120_000);
