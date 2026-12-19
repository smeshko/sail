// sail's own `groom` workflow when the judge chooses a `split`, end to end through the CLI on the fakes: act files each
// slice as a ticket of its own, relates it to the original, chains the slices and blocks the original by the last, and
// the run ends `manual` with no plan.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { EXIT_FAILED, EXIT_OK, EXIT_SUSPENDED } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { readStatus } from '../src/engine/run-dir';
import { readEvents } from '../src/events/consumers/ndjson';
import { patchTicket } from './helpers/fixture';
import {
  fakeTicket,
  GROOM_RUN,
  lastComment,
  onlyRun,
  reseed,
  type SeededTicket,
  seedDuplicate,
  seedTickets,
  writeGroomRepo,
} from './helpers/groom-fixture';
import { runCaptured } from './helpers/run-captured';
import { sail } from './helpers/sail-process';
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

async function groom(repo: TempRepo, extra: string[] = []): Promise<string> {
  const { code, stderr } = await runCaptured([...GROOM_RUN, ...extra], repo.dir, { env: repo.env });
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

const split = (slices: unknown[] = SLICES) => ({ kind: 'split', reason: 'two pull requests', slices });
const createdEvents = (dir: string) => readEvents(dir).filter((event) => event.type === 'ticket:created');
const slice = (title: string) => ({ ...SLICES[0], title });

test.each([
  ['one slice', [SLICES[0]], '- reported, not marked: split (1 slice, under 2)'],
  ['six slices', ['a', 'b', 'c', 'd', 'e', 'f'].map(slice), '- reported, not marked: split (6 slices, over 5)'],
])(
  'groom reports a split of %s and files nothing',
  async (_name, slices, line) => {
    await withTempRepo(async (repo) => {
      splitRepo(repo, { actions: [split(slices)] });
      const dir = await groom(repo);
      expect(createdEvents(dir)).toEqual([]);
      expect(lastComment(repo.dir)).toContain(line);
      expect(readJournal(dir).entries.find((entry) => entry.key === 'act#1')?.output).toMatchObject({ filed: [] });
      expect(keysOf(dir)).toContain('plan#1');
      expect(fakeTicket(repo.dir, 'FAKE-2').labels).toContain('planned');
    });
  },
  180_000,
);

test.each([
  ['a started ticket', { state: { type: 'started', name: 'In Progress' } }],
  ['an epic', { labels: ['groom', 'feature', 'core', 'epic'] }],
])(
  'groom never splits %s',
  async (_name, options) => {
    await withTempRepo(async (repo) => {
      splitRepo(repo, options);
      // A started ticket is refused unless forced.
      const dir = await groom(repo, ['--force']);
      expect(createdEvents(dir)).toEqual([]);
      expect(lastComment(repo.dir)).toContain('- reported, not marked: split (started or an epic)');
    });
  },
  180_000,
);

test('groom applies one split per run', async () => {
  await withTempRepo(async (repo) => {
    splitRepo(repo, { actions: [split(), split([slice('Other one'), slice('Other two')])] });
    const dir = await groom(repo);
    expect(createdEvents(dir)).toHaveLength(2);
    expect(fakeTicket(repo.dir, 'FAKE-3').title).toBe('Sum the call costs');
    expect(lastComment(repo.dir)).toContain('- reported, not marked: split (a split is already applied)');
  });
}, 180_000);

const MERGE = { kind: 'merge', into: 'FAKE-2', absorb: ['FAKE-1'], description: 'Both asks.' };
const CANCEL = { kind: 'cancel', reason: 'not worth it' };
const DUPLICATE = { kind: 'duplicate', of: 'FAKE-1' };

/** A repository whose worth check backs a cancel, names FAKE-1 for a merge, and whose duplicates check names it too. */
function removalRepo(repo: TempRepo, actions: Action[]): void {
  const sailDir = splitRepo(repo, { actions });
  reseed(sailDir, 'worth', (output) => {
    Object.assign(output, {
      verdict: 'cancel',
      confidence: 0.95,
      merges: [{ ticketKey: 'FAKE-1', confidence: 0.9, why: 'the same footer' }],
    });
  });
  seedDuplicate(sailDir, 0.9);
  repo.git('add', '.sail/fake');
  repo.git('commit', '-q', '-m', 'seed a removal');
}

test('a split and a cancel, a merge or a duplicate never apply together: the first wins', async () => {
  const cases: [string, Action[], (repoDir: string, comment: string) => void][] = [
    [
      'split then cancel',
      [split(), CANCEL],
      (repoDir, comment) => {
        expect(fakeTicket(repoDir, 'FAKE-2').state.type).toBe('unstarted');
        expect(fakeTicket(repoDir, 'FAKE-3').title).toBe('Sum the call costs');
        expect(comment).toContain('- reported, not marked: cancel (the ticket is split)');
      },
    ],
    [
      'cancel then split',
      [CANCEL, split()],
      (repoDir, comment) => {
        expect(fakeTicket(repoDir, 'FAKE-2').state.type).toBe('canceled');
        expect(() => fakeTicket(repoDir, 'FAKE-3')).toThrow('no ticket FAKE-3');
        expect(comment).toContain('- reported, not marked: split (the ticket is already canceled)');
      },
    ],
    [
      'merge then split',
      [MERGE, split()],
      (repoDir, comment) => {
        expect(() => fakeTicket(repoDir, 'FAKE-3')).toThrow('no ticket FAKE-3');
        expect(comment).toContain('- applied: merge FAKE-1 into FAKE-2');
        expect(comment).toContain('- reported, not marked: split (a merge is already applied)');
      },
    ],
    [
      'split then merge',
      [split(), MERGE],
      (repoDir, comment) => {
        expect(fakeTicket(repoDir, 'FAKE-3').title).toBe('Sum the call costs');
        expect(comment).toContain('- reported, not marked: merge of FAKE-1 into FAKE-2 (the ticket is split)');
      },
    ],
    [
      'split then duplicate',
      [split(), DUPLICATE],
      (repoDir, comment) => {
        expect(fakeTicket(repoDir, 'FAKE-2').state.name).toBe('Backlog');
        expect(comment).toContain('- reported, not marked: duplicate of FAKE-1 (confidence 0.90, the ticket is split)');
      },
    ],
  ];
  for (const [name, actions, check] of cases) {
    await withTempRepo(async (repo) => {
      removalRepo(repo, actions);
      await groom(repo);
      try {
        check(repo.dir, lastComment(repo.dir));
      } catch (error) {
        throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }
}, 600_000);

test('a groom run suspended after filing its slices files none again on resume', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = splitRepo(repo);
    // The provider refuses the label swap three times, after the slices are filed and the report is posted.
    patchTicket(sailDir, 'FAKE-2', { answers: { removeLabel: ['unavailable', 'unavailable', 'unavailable', 'ok'] } });
    repo.git('add', '.sail/fake');
    repo.git('commit', '-q', '-m', 'script the label answers');
    const first = await sail(repo.dir, repo.env, GROOM_RUN);
    expect(first.code).toBe(EXIT_SUSPENDED);
    const dir = onlyRun(repo.dir);
    expect(readStatus(dir)).toMatchObject({ status: 'suspended', stopReason: 'port_unavailable' });
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toContain('groom');
    expect(fakeTicket(repo.dir, 'FAKE-4').title).toBe('Print the total line');

    const resumed = await sail(repo.dir, repo.env, ['resume', basename(dir)]);
    expect(resumed.code).toBe(EXIT_OK);
    expect(readStatus(dir)).toEqual({ status: 'completed' });
    expect(() => fakeTicket(repo.dir, 'FAKE-5')).toThrow('no ticket FAKE-5');
    expect(createdEvents(dir)).toHaveLength(2);
    const original = fakeTicket(repo.dir, 'FAKE-2');
    expect(original.labels).not.toContain('groom');
    expect(original.labels).toContain('manual');
    expect(original.comments.filter((each) => each.body.includes('## Actions'))).toHaveLength(1);
  });
}, 180_000);

test('groom fails a split of a ticket an earlier run already split, and leaves it designated', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = splitRepo(repo);
    seedTickets(sailDir, (tickets) =>
      tickets.push({
        ticketKey: 'FAKE-3',
        title: 'Sum the call costs',
        description: 'Add the total.\n\nSplit from FAKE-2 (slice 1 of 2) by sail run OLD-RUN.\n',
        state: { type: 'unstarted', name: 'Todo' },
        labels: ['groom'],
        attachments: [],
        comments: [],
        links: [],
      } as SeededTicket),
    );
    repo.git('add', '.sail/fake');
    repo.git('commit', '-q', '-m', 'an earlier split');
    const { code } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect(code).toBe(EXIT_FAILED);
    const dir = onlyRun(repo.dir);
    expect(readStatus(dir)).toMatchObject({ status: 'failed' });
    const actDir = join(dir, readdirSync(dir).find((name) => name.endsWith('-act')) ?? 'no-act', 'call-1');
    const records = readdirSync(actDir)
      .filter((name) => name.endsWith('.json') || name.endsWith('.log'))
      .map((name) => readFileSync(join(actDir, name), 'utf8'))
      .join('\n');
    expect(records).toContain('already split by sail run OLD-RUN: FAKE-3');
    expect(() => fakeTicket(repo.dir, 'FAKE-4')).toThrow('no ticket FAKE-4');
    expect(createdEvents(dir)).toEqual([]);
    const original = fakeTicket(repo.dir, 'FAKE-2');
    expect(original.labels).toContain('groom');
    expect(original.comments).toHaveLength(1);
  });
}, 180_000);

test('decide’s prompt offers the split and says the workflow files its slices', async () => {
  await withTempRepo(async (repo) => {
    splitRepo(repo);
    const dir = await groom(repo);
    const decideDir = join(dir, readdirSync(dir).find((name) => name.endsWith('-decide')) ?? 'no-decide', 'call-1');
    const prompt = readFileSync(join(decideDir, 'prompt.md'), 'utf8');
    expect(prompt).toContain('| `split`');
    expect(prompt).toContain('Split from');
    expect(prompt).not.toContain('or file a ticket');
  });
}, 120_000);

test('a slice blocked by the one before it is judged by a run of its own, and its plan is held while that one is open', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = splitRepo(repo);
    await groom(repo);
    reseed(sailDir, 'decide', (output) => {
      output.actions = [];
      output.questions = [];
    });
    repo.git('add', '.sail/fake');
    repo.git('commit', '-q', '-m', 'decide takes no action');
    // FAKE-4 waits on FAKE-3, which is still open: groom judges a ticket whatever its prerequisites, but holds its plan.
    const { code, stderr } = await sail(repo.dir, repo.env, ['FAKE-4', '--workflow', 'groom']);
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    const labels = fakeTicket(repo.dir, 'FAKE-4').labels;
    expect(labels).toContain('groomed');
    expect(labels).not.toContain('planned');
    expect(labels).not.toContain('groom');
  });
}, 240_000);

test('groom never splits a slice again, nor merges it or marks it a duplicate of its origin or a sibling slice', async () => {
  const cases: [string, Action[], string][] = [
    ['split of a slice', [split()], '- reported, not marked: split (a slice of FAKE-1)'],
    [
      'merge with its origin',
      [MERGE],
      '- reported, not marked: merge of FAKE-1 into FAKE-2 (FAKE-1 of the same split as this ticket)',
    ],
    [
      'merge with a sibling slice',
      [{ ...MERGE, absorb: ['FAKE-3'] }],
      '- reported, not marked: merge of FAKE-3 into FAKE-2 (FAKE-3 of the same split as this ticket)',
    ],
    [
      'duplicate of its origin',
      [DUPLICATE],
      '- reported, not marked: duplicate of FAKE-1 (of the same split as this ticket)',
    ],
  ];
  for (const [name, actions, line] of cases) {
    await withTempRepo(async (repo) => {
      const sailDir = splitRepo(repo, { actions });
      patchTicket(sailDir, 'FAKE-2', {
        description: 'Show the cost total.\n\nSplit from FAKE-1 (slice 1 of 2) by sail run OLD-RUN.\n',
      });
      seedTickets(sailDir, (tickets) =>
        tickets.push({
          ticketKey: 'FAKE-3',
          title: 'Print the total line',
          description: 'Print it.\n\nSplit from FAKE-1 (slice 2 of 2) by sail run OLD-RUN.\n',
          state: { type: 'unstarted', name: 'Todo' },
          labels: ['feature'],
          attachments: [],
          comments: [],
          links: [],
        } as SeededTicket),
      );
      reseed(sailDir, 'worth', (output) => {
        Object.assign(output, {
          verdict: 'keep',
          confidence: 0.9,
          merges: [
            { ticketKey: 'FAKE-1', confidence: 0.9, why: 'the same total' },
            { ticketKey: 'FAKE-3', confidence: 0.9, why: 'the same total' },
          ],
        });
      });
      seedDuplicate(sailDir, 0.9);
      repo.git('add', '.sail/fake');
      repo.git('commit', '-q', '-m', 'seed a slice');
      const dir = await groom(repo);
      try {
        expect(createdEvents(dir)).toEqual([]);
        expect(fakeTicket(repo.dir, 'FAKE-1').state.type).toBe('unstarted');
        expect(fakeTicket(repo.dir, 'FAKE-2').state.type).toBe('unstarted');
        expect(fakeTicket(repo.dir, 'FAKE-3').state.type).toBe('unstarted');
        expect(lastComment(repo.dir)).toContain(line);
      } catch (error) {
        throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }
}, 600_000);
