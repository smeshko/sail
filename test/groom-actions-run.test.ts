// sail's own `groom` workflow, end to end through the CLI on the fakes: `sail FAKE-2 --workflow groom` in a temporary
// repository that holds a copy of the repository's own `.sail/`, its ports all fake (.sail/fake/*.json). The other parts are
// `test/groom-*-run.test.ts`, which share `test/helpers/groom-fixture.ts`.
// This part covers edits, duplicates marked or reported, refused actions, relations and `blocked_by`.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK } from '../src/cli/exit-codes';
import { readEvents } from '../src/events/consumers/ndjson';
import { edit, seedHarness } from './helpers/fixture';
import {
  duplicatesCall,
  fakeTicket,
  GROOM_RUN,
  lastComment,
  NEW_TITLE,
  onlyRun,
  reseed,
  seedDuplicate,
  writeGroomRepo,
} from './helpers/groom-fixture';
import { runCaptured } from './helpers/run-captured';
import { withTempRepo } from './helpers/temp-repo';

test("groom applies the judge's edit and reports a duplicate under the threshold without marking it", async () => {
  await withTempRepo(async (repo) => {
    writeGroomRepo(repo);
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    expect(ticket.description).toBe(
      "`sail show` should say what a run spent. Add the total of every call's cost at the end of its output.",
    );
    expect(ticket.title).toBe(NEW_TITLE);
    expect(ticket.state).toEqual({ type: 'unstarted', name: 'Backlog' });
    expect(ticket.links).toEqual([]);
    const comment = lastComment(repo.dir);
    expect(comment).toContain('- applied: edit title');
    expect(comment).toContain('- reported, not marked: duplicate of FAKE-1 (confidence 0.60, under 0.80)');
    const types = readEvents(onlyRun(repo.dir)).map((event) => event.type);
    expect(types).toContain('ticket:edited');
    expect(types).not.toContain('ticket:related');
  });
}, 120_000);

test('groom applies a title-only edit to a ticket with no description, and leaves the description empty', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    edit(
      sailDir,
      'fake/tickets.json',
      `"description": "\`sail show\` should say what a run spent. Add the total of every call's cost at the end of its output."`,
      '"description": ""',
    );
    repo.git('commit', '-am', 'FAKE-2 has no description');
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    expect([ticket.title, ticket.description]).toEqual([NEW_TITLE, '']);
    expect(lastComment(repo.dir)).toContain('- applied: edit title');
  });
}, 120_000);

test('groom reports an edit that names neither a title nor a description, and edits nothing', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    const [answer] = JSON.parse(readFileSync(join(sailDir, 'fake', 'harness.json'), 'utf8')).decide;
    answer.output.actions = [{ kind: 'edit' }];
    seedHarness(sailDir, 'decide', [answer]);
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    const comment = lastComment(repo.dir);
    expect(comment).toContain('- reported, not marked: edit (names neither a title nor a description)');
    expect(comment).not.toContain('- applied:');
    expect(readEvents(onlyRun(repo.dir)).map((event) => event.type)).not.toContain('ticket:edited');
  });
}, 120_000);

test('groom marks a duplicate the check named at or above the threshold', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    seedDuplicate(sailDir, 0.95);
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    expect(ticket.links.map((link) => link.title?.split(':')[0])).toEqual(['duplicate FAKE-1']);
    expect(ticket.state.type).toBe('canceled');
    expect(lastComment(repo.dir)).toContain('- applied: duplicate FAKE-1');
    const related = readEvents(onlyRun(repo.dir)).filter((event) => event.type === 'ticket:related');
    expect(related.map((event) => (event as { kind?: string }).kind)).toEqual(['duplicate']);
  });
}, 120_000);

test('groom marks a duplicate the check named at exactly the threshold', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    seedDuplicate(sailDir, 0.8);
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    expect(fakeTicket(repo.dir, 'FAKE-2').state.type).toBe('canceled');
    expect(lastComment(repo.dir)).toContain('- applied: duplicate FAKE-1');
  });
}, 120_000);

test('groom reports, never marks, a duplicate of a ticket the check did not name', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    seedDuplicate(sailDir);
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    expect(duplicatesCall(onlyRun(repo.dir)).output).toEqual({ candidates: [] });
    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    expect(ticket.state.type).toBe('unstarted');
    expect(ticket.links).toEqual([]);
    expect(lastComment(repo.dir)).toContain(
      '- reported, not marked: duplicate of FAKE-1 (not named by the duplicates check)',
    );
  });
}, 120_000);

test('groom marks only the first duplicate, and reports a second', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    seedDuplicate(sailDir, 0.95);
    const [answer] = JSON.parse(readFileSync(join(sailDir, 'fake', 'harness.json'), 'utf8')).decide;
    answer.output.actions = [
      { kind: 'duplicate', of: 'FAKE-1' },
      { kind: 'duplicate', of: 'FAKE-1' },
    ];
    seedHarness(sailDir, 'decide', [answer]);
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    const related = readEvents(onlyRun(repo.dir)).filter((event) => event.type === 'ticket:related');
    expect(related).toHaveLength(1);
    const comment = lastComment(repo.dir);
    expect(comment).toContain('- applied: duplicate FAKE-1');
    expect(comment).toContain(
      '- reported, not marked: duplicate of FAKE-1 (confidence 0.95, a duplicate is already marked)',
    );
  });
}, 120_000);

test('an action the port refuses is reported as failed, and the ticket is still commented and unlabelled', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    const [answer] = JSON.parse(readFileSync(join(sailDir, 'fake', 'harness.json'), 'utf8')).decide;
    // A blank description is a body the port refuses.
    answer.output.actions = [{ kind: 'edit', description: ' ' }];
    seedHarness(sailDir, 'decide', [answer]);
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    expect(ticket.labels).not.toContain('groom');
    expect(ticket.description).not.toBe(' ');
    expect(lastComment(repo.dir)).toContain('- failed: edit (');
  });
}, 120_000);

test('groom reports, never applies, a relation to its own ticket or to one the intake did not list as open', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    const [answer] = JSON.parse(readFileSync(join(sailDir, 'fake', 'harness.json'), 'utf8')).decide;
    answer.output.actions = [
      { kind: 'duplicate', of: 'FAKE-2' },
      { kind: 'duplicate', of: 'FAKE-9' },
      { kind: 'related', to: 'FAKE-2' },
      { kind: 'blocks', to: 'FAKE-9' },
      { kind: 'blocked_by', to: 'FAKE-2' },
      { kind: 'blocked_by', to: 'FAKE-9' },
    ];
    seedHarness(sailDir, 'decide', [answer]);
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    expect(ticket.state.type).toBe('unstarted');
    expect(ticket.links).toEqual([]);
    const comment = lastComment(repo.dir);
    for (const line of [
      '- reported, not marked: duplicate of FAKE-2 (this ticket itself)',
      '- reported, not marked: duplicate of FAKE-9 (not an open ticket the intake listed)',
      '- reported, not marked: related FAKE-2 (this ticket itself)',
      '- reported, not marked: blocks FAKE-9 (not an open ticket the intake listed)',
      '- reported, not marked: blocked_by FAKE-2 (this ticket itself)',
      '- reported, not marked: blocked_by FAKE-9 (not an open ticket the intake listed)',
    ]) {
      expect(comment).toContain(line);
    }
    expect(comment).not.toContain('- applied:');
    expect(comment).not.toContain('- failed:');
  });
}, 120_000);

test('groom records a prerequisite the judge names as blocked_by: FAKE-2 is blocked by FAKE-1', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    reseed(sailDir, 'decide', (output) => {
      output.actions = [{ kind: 'blocked_by', to: 'FAKE-1' }];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    // The fake stores a ticket's prerequisites as bare keys.
    expect(ticket.prerequisites as unknown).toEqual(['FAKE-1']);
    expect(ticket.links.map((link) => link.title ?? '').some((title) => title.startsWith('blocked by FAKE-1'))).toBe(
      true,
    );
    const related = readEvents(onlyRun(repo.dir)).filter((event) => event.type === 'ticket:related');
    expect(related).toContainEqual(expect.objectContaining({ ticketKey: 'FAKE-1', kind: 'blocks', to: 'FAKE-2' }));
    expect(lastComment(repo.dir)).toContain('- applied: blocked_by FAKE-1');
  });
}, 120_000);
