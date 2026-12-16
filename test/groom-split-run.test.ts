// sail's own `groom` workflow when the judge chooses a `split`, end to end through the CLI on the fakes: act files each
// slice as a ticket of its own, relates it to the original, chains the slices and blocks the original by the last, and
// the run ends `manual` with no plan.
import { expect, test } from 'bun:test';
import { basename } from 'node:path';
import { EXIT_OK } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { readStatus } from '../src/engine/run-dir';
import { readEvents } from '../src/events/consumers/ndjson';
import { patchTicket } from './helpers/fixture';
import { fakeTicket, GROOM_RUN, lastComment, onlyRun, reseed, writeGroomRepo } from './helpers/groom-fixture';
import { runCaptured } from './helpers/run-captured';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

const SLICES = [
  {
    title: 'Sum the call costs',
    description: 'Add the total of every call cost to the summary.',
    acceptance: ['the summary holds the sum', 'a run with no calls sums to 0'],
  },
  {
    title: 'Print the total line',
    description: 'Print the summary total as the last line of sail show.',
    acceptance: ['sail show ends with total $<cost>'],
  },
];

type Action = Record<string, unknown>;

interface Options {
  actions?: Action[];
  labels?: string[];
  state?: { type: string; name: string };
  /** Skip the three checks, as a ticket whose rulings answer every earlier question does. */
  ruled?: boolean;
}

/** A groom repository whose decide answer is `actions` (a two-slice split unless it says otherwise), no questions. */
function splitRepo(repo: TempRepo, options: Options = {}): string {
  const sailDir = writeGroomRepo(repo);
  const split = { kind: 'split', reason: 'two pull requests', slices: SLICES };
  reseed(sailDir, 'decide', (output) => {
    output.actions = options.actions ?? [split];
    output.questions = [];
  });
  patchTicket(sailDir, 'FAKE-2', {
    labels: options.labels ?? ['groom', 'feature', 'core'],
    ...(options.state === undefined ? {} : { state: options.state }),
    ...(options.ruled
      ? {
          description: 'Show the cost total.\n\n## Rulings\n\n1. Exclude reused calls.\n',
          comments: [
            {
              author: 'sail',
              body: [
                'The earlier report.',
                '',
                '## Open questions',
                '',
                '1. Should the total include the calls a seeded run reused?',
                '   - include reused: the whole cost',
                '   - **exclude reused (recommended)**: what this run spent',
                '',
                '   Why: reused calls cost nothing (`src/cli/commands/show.ts:40`)',
                '',
                '## Actions',
                '',
                '- none',
                '',
                'sail run FAKE-2-earlier groomed this ticket.',
              ].join('\n'),
            },
          ],
        }
      : {}),
  });
  repo.git('add', '.sail/fake');
  repo.git('commit', '-q', '-m', 'seed a split');
  return sailDir;
}

async function groom(repo: TempRepo): Promise<string> {
  const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
  expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
  const dir = onlyRun(repo.dir);
  expect(readStatus(dir)).toEqual({ status: 'completed' });
  return dir;
}

/** The ticket keys the fake stores as a ticket's prerequisites. */
const prerequisites = (repoDir: string, ticketKey: string) =>
  (fakeTicket(repoDir, ticketKey) as unknown as { prerequisites?: string[] }).prerequisites ?? [];

const keysOf = (dir: string) => readJournal(dir).entries.map((entry) => entry.key);

test('groom splits a ticket: files each slice with groom and the original’s labels, chains them and blocks the original by the last', async () => {
  await withTempRepo(async (repo) => {
    splitRepo(repo);
    const dir = await groom(repo);
    const runId = basename(dir);

    for (const [index, slice] of SLICES.entries()) {
      const filed = fakeTicket(repo.dir, `FAKE-${index + 3}`);
      expect(filed.title).toBe(slice.title);
      expect(filed.state.type).toBe('unstarted');
      expect([...filed.labels].sort()).toEqual(['core', 'feature', 'groom']);
      expect(filed.description).toContain(slice.description);
      expect(filed.description).toContain(`## Done when\n\n${slice.acceptance.map((each) => `- ${each}`).join('\n')}`);
      expect(filed.description.trimEnd().split('\n').at(-1)).toBe(
        `Split from FAKE-2 (slice ${index + 1} of 2) by sail run ${runId}.`,
      );
      // A pair has one relation: the last slice's block replaces its `related`, the first slice keeps it.
      const wanted = index === SLICES.length - 1 ? 'blocks FAKE-2' : 'related FAKE-2';
      expect(filed.links.some((link) => link.title?.startsWith(wanted))).toBe(true);
    }
    expect(prerequisites(repo.dir, 'FAKE-4')).toEqual(['FAKE-3']);
    expect(prerequisites(repo.dir, 'FAKE-2')).toContain('FAKE-4');
    const related = readEvents(dir).filter((event) => event.type === 'ticket:related');
    expect(related.at(-1)).toMatchObject({ ticketKey: 'FAKE-4', kind: 'blocks', to: 'FAKE-2' });

    const original = fakeTicket(repo.dir, 'FAKE-2');
    expect(original.state.name).toBe('Backlog');
    expect([...original.labels].sort()).toEqual(['core', 'feature', 'manual']);
    expect(original.attachments).toEqual([]);
    const comment = lastComment(repo.dir);
    expect(comment).toContain('- applied: split into FAKE-3, FAKE-4 (two pull requests)');
    expect(comment).toContain('## Open questions\n\n- none');
    expect(comment).toContain('Labelled `manual`.');

    const keys = keysOf(dir);
    expect(keys.slice(-3)).toEqual(['decide#1', 'jev-settled#1', 'act#1']);
    expect(keys).not.toContain('plan#1');
    expect(keys).not.toContain('overlap#1');
    const acted = readJournal(dir).entries.find((entry) => entry.key === 'act#1')?.output;
    expect(acted).toMatchObject({
      labelled: ['manual'],
      filed: [
        { ticketKey: 'FAKE-3', title: SLICES[0]?.title },
        { ticketKey: 'FAKE-4', title: SLICES[1]?.title },
      ],
    });
  });
}, 120_000);

test('a split’s slices take the labels the same run sets', async () => {
  await withTempRepo(async (repo) => {
    splitRepo(repo, {
      actions: [
        { kind: 'split', reason: 'two pull requests', slices: SLICES },
        { kind: 'labels', set: { type: 'bug', platform: 'cli' } },
      ],
    });
    await groom(repo);
    for (const key of ['FAKE-3', 'FAKE-4']) {
      expect([...fakeTicket(repo.dir, key).labels].sort()).toEqual(['bug', 'cli', 'groom']);
    }
  });
}, 120_000);

test('a split is applied on a run whose checks were skipped', async () => {
  await withTempRepo(async (repo) => {
    splitRepo(repo, { ruled: true });
    const dir = await groom(repo);
    expect(keysOf(dir)).not.toContain('worth#1');
    expect(fakeTicket(repo.dir, 'FAKE-3').title).toBe('Sum the call costs');
    expect(lastComment(repo.dir)).toContain('- applied: split into FAKE-3, FAKE-4 (two pull requests)');
  });
}, 120_000);
