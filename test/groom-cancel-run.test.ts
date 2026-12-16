// sail's own `groom` workflow, end to end through the CLI on the fakes: `sail FAKE-2 --workflow groom` in a temporary
// repository that holds a copy of the repository's own `.sail/`, its ports all fake (.sail/fake/*.json). The other parts are
// `test/groom-*-run.test.ts`, which share `test/helpers/groom-fixture.ts`.
// This part covers cancels, their thresholds and merges.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { readEvents } from '../src/events/consumers/ndjson';
import { edit } from './helpers/fixture';
import {
  fakeTicket,
  GROOM_RUN,
  lastComment,
  onlyRun,
  reseed,
  seedDuplicate,
  writeGroomRepo,
} from './helpers/groom-fixture';
import { runCaptured } from './helpers/run-captured';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

test('groom cancels a ticket the worth check gave cancel at the threshold, and labels it groomed and runs no questions check', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    reseed(sailDir, 'worth', (output) => {
      Object.assign(output, { verdict: 'cancel', confidence: 0.6 });
    });
    reseed(sailDir, 'decide', (output) => {
      output.actions = [{ kind: 'cancel', reason: 'a tidy-up nobody would notice' }];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    expect(ticket.state).toEqual({ type: 'canceled', name: 'Canceled' });
    expect(ticket.labels).toEqual(['groomed']);
    // A ticket an action ended is never planned.
    const keys = readJournal(onlyRun(repo.dir)).entries.map((entry) => entry.key);
    expect(keys).not.toContain('plan#1');
    expect(keys).not.toContain('questions#1');
    const [findings] = readdirSync(onlyRun(repo.dir))
      .filter((name) => name.includes('decide'))
      .map((name) => JSON.parse(readFileSync(join(onlyRun(repo.dir), name, 'call-1', 'in', 'findings.json'), 'utf8')));
    expect(findings.questions).toEqual({ questions: [] });
    expect(ticket.attachments).toEqual([]);
    const comment = lastComment(repo.dir);
    expect(comment).toContain('- applied: cancel (a tidy-up nobody would notice)');
    expect(comment).toContain('## Open questions\n\n- none\n\n## Actions');
    expect(comment).not.toContain('(recommended)');
  });
}, 120_000);

test('groom cancels a stale ticket whatever the worth check gave', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    reseed(sailDir, 'worth', (output) => {
      Object.assign(output, { verdict: 'keep', confidence: 0.9, stale: true });
    });
    reseed(sailDir, 'decide', (output) => {
      output.actions = [{ kind: 'cancel', reason: 'stale' }];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    expect(fakeTicket(repo.dir, 'FAKE-2').state.type).toBe('canceled');
  });
}, 120_000);

test('groom runs the questions check on a keep that worth found stale', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    reseed(sailDir, 'worth', (output) => {
      Object.assign(output, { verdict: 'keep', confidence: 0.9, stale: true });
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    expect(readJournal(onlyRun(repo.dir)).entries.map((entry) => entry.key)).toContain('questions#1');
  });
}, 120_000);

test('groom reports, never applies, a cancel the checks do not back', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    reseed(sailDir, 'decide', (output) => {
      output.actions = [{ kind: 'cancel', reason: 'too small' }];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    expect(fakeTicket(repo.dir, 'FAKE-2').state.type).toBe('unstarted');
    expect(lastComment(repo.dir)).toContain(
      '- reported, not marked: cancel (the worth check gave keep at 0.70, at or over 0.60, and the ticket is not stale)',
    );
    expect(readEvents(onlyRun(repo.dir)).map((event) => event.type)).not.toContain('ticket:updated');
  });
}, 120_000);

/** Runs groom with the worth check at `verdict` and `confidence`, FAKE-2 labelled `code-review` when `fromReview`. */
async function cancelWith(
  repo: TempRepo,
  verdict: string,
  confidence: number,
  fromReview = false,
  settings: Record<string, unknown> = {},
) {
  const sailDir = writeGroomRepo(repo);
  if (Object.keys(settings).length > 0) {
    const file = join(sailDir, 'workflows', 'groom', 'settings.json');
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), ...settings }));
  }
  if (fromReview) edit(sailDir, 'fake/tickets.json', '"labels": ["groom"]', '"labels": ["groom", "code-review"]');
  reseed(sailDir, 'worth', (output) => {
    Object.assign(output, { verdict, confidence });
  });
  reseed(sailDir, 'decide', (output) => {
    output.actions = [{ kind: 'cancel', reason: 'no case for it' }];
  });
  const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
  expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
  return fakeTicket(repo.dir, 'FAKE-2').state.type;
}

test.each([
  ['a cancel at 0.59', 'cancel', 0.59, false, 'unstarted'],
  ['a keep under 0.60', 'keep', 0.59, false, 'canceled'],
  ['a keep at 0.60', 'keep', 0.6, false, 'unstarted'],
  ['a cancel at 0.50 on a code-review ticket', 'cancel', 0.5, true, 'canceled'],
  ['a cancel at 0.49 on a code-review ticket', 'cancel', 0.49, true, 'unstarted'],
  ['a keep at 0.69 on a code-review ticket', 'keep', 0.69, true, 'canceled'],
  ['a keep at 0.70 on a code-review ticket', 'keep', 0.7, true, 'unstarted'],
])(
  'with the worth check giving %s, the judge asking for a cancel leaves FAKE-2 %s',
  async (_name, verdict, confidence, fromReview, state) => {
    await withTempRepo(async (repo) => {
      expect<string>(await cancelWith(repo, verdict as string, confidence as number, fromReview as boolean)).toBe(
        state as string,
      );
    });
  },
  120_000,
);

test('a lower cancel bar in groom’s settings.json lets through the cancel the present one holds back, and the run header records it', async () => {
  await withTempRepo(async (repo) => {
    const state = await cancelWith(repo, 'cancel', 0.55, false, { cancel: { cancel: 0.5, keep: 0.6 } });
    expect(state).toBe('canceled');
    const header = JSON.parse(readFileSync(join(onlyRun(repo.dir), 'run.json'), 'utf8'));
    expect(header.settings.cancel).toEqual({ cancel: 0.5, keep: 0.6 });
  });
}, 120_000);

test("the repository's groom settings.json holds the values the constants had", () => {
  const file = join(import.meta.dir, '..', '.sail', 'workflows', 'groom', 'settings.json');
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
    cancel: { cancel: 0.6, keep: 0.6 },
    reviewCancel: { cancel: 0.5, keep: 0.7 },
    mergeConfidence: 0.65,
    duplicateConfidence: 0.8,
    maxAbsorbed: 5,
    ruledYes: 0.6,
    leakYes: 0.65,
    rankLimit: 3,
    rankFloor: 0.05,
    jevFirst: { settle: false, keep: 0.8, stale: 0.2, none: 0.8 },
  });
});

const MERGED = 'Print the total.\n\n## Merged from FAKE-2\n\nShow the cost total.';

test.each([
  ['the worth check names FAKE-1 at 0.65', 0.65, 0.6, 'canceled'],
  ['the duplicates check alone names FAKE-1 at 0.79', 0.3, 0.79, 'unstarted'],
  ['the duplicates check alone names FAKE-1 at 0.80', 0.3, 0.8, 'canceled'],
])(
  'when %s, a merge of FAKE-2 into FAKE-1 leaves FAKE-2 %s',
  async (_name, worth, duplicate, state) => {
    await withTempRepo(async (repo) => {
      const sailDir = writeGroomRepo(repo);
      seedDuplicate(sailDir, duplicate as number);
      reseed(sailDir, 'worth', (output) => {
        output.merges = [{ ticketKey: 'FAKE-1', confidence: worth, why: 'one footer line' }];
      });
      reseed(sailDir, 'decide', (output) => {
        output.actions = [{ kind: 'merge', into: 'FAKE-1', absorb: ['FAKE-2'], description: MERGED }];
      });
      const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
      expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
      expect<string>(fakeTicket(repo.dir, 'FAKE-2').state.type).toBe(state as string);
    });
  },
  120_000,
);

test('groom merges the ticket into another the worth check named: the survivor takes the description, the ticket is canceled as its duplicate', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    reseed(sailDir, 'worth', (output) => {
      output.merges = [{ ticketKey: 'FAKE-1', confidence: 0.9, why: 'one footer line' }];
    });
    reseed(sailDir, 'decide', (output) => {
      output.actions = [{ kind: 'merge', into: 'FAKE-1', absorb: ['FAKE-2'], description: MERGED }];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    expect(fakeTicket(repo.dir, 'FAKE-1').description).toBe(MERGED);
    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    expect(ticket.state.type).toBe('canceled');
    expect(ticket.links.map((link) => link.title?.split(':')[0])).toEqual(['duplicate FAKE-1']);
    expect(ticket.labels).toEqual(['groomed']);
    expect(lastComment(repo.dir)).toContain('- applied: merge FAKE-2 into FAKE-1');
  });
}, 120_000);

test('groom reports a merge under the threshold, and one that would absorb a started ticket, and changes no ticket', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    edit(sailDir, 'fake/tickets.json', '"name": "Todo"', '"name": "In Progress"');
    edit(
      sailDir,
      'fake/tickets.json',
      '"type": "unstarted",\n        "name": "In Progress"',
      '"type": "started",\n        "name": "In Progress"',
    );
    repo.git('commit', '-am', 'FAKE-1 is started');
    reseed(sailDir, 'decide', (output) => {
      output.actions = [
        { kind: 'merge', into: 'FAKE-1', absorb: ['FAKE-2'], description: MERGED },
        { kind: 'merge', into: 'FAKE-2', absorb: ['FAKE-1'], description: MERGED },
      ];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    expect(fakeTicket(repo.dir, 'FAKE-2').state.type).toBe('unstarted');
    expect(fakeTicket(repo.dir, 'FAKE-1').description).not.toBe(MERGED);
    const comment = lastComment(repo.dir);
    expect(comment).toContain(
      '- reported, not marked: merge of FAKE-2 into FAKE-1 (FAKE-1 at worth 0.60, under 0.65; duplicates 0.60, under 0.80)',
    );
    expect(comment).toContain('- reported, not marked: merge of FAKE-1 into FAKE-2 (FAKE-1 started or an epic)');
  });
}, 120_000);
