// The ticket story (ADW-702): one line per run from its journal, and the questions groom asked with how a later groom
// run's rulings settled them.
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { index } from '../../src/dashboard/files';
import { foldStory, LINE_MAX, type StoryRun, storyLine, ticketStory } from '../../src/dashboard/ticket-story';
import type { JournalEntry } from '../../src/engine/journal';
import { ADW_653_RUNS, type DenseMachine, seedAdw653, seedTicket } from '../helpers/dashboard';

let machine: DenseMachine | undefined;
afterEach(() => {
  machine?.remove();
  machine = undefined;
});

/** A journal line of `stage`'s call `call`. */
const entry = (stage: string, output: unknown, call = 1): JournalEntry => ({
  seq: 1,
  key: `${stage}#${call}`,
  stage,
  call,
  outcome: 'done',
  output,
  reason: null,
  files: {},
  resultPath: `00-${stage}/call-${call}/result.json`,
  recordedAt: '2026-12-16T08:00:00.000Z',
});

const question = (ask: string) => ({ ask, options: [], recommend: '', why: '', cites: [] });
/** Act's comment as groom's act stage writes it, its `## Open questions` section listing `asks`. */
const comment = (runId: string, asks: string[]): string =>
  [
    '## Worth',
    '',
    'Kept.',
    '',
    '## Open questions',
    '',
    ...(asks.length === 0
      ? ['- none']
      : asks.flatMap((ask, at) => [`${at + 1}. ${ask}`, '   - a: one', '', '   Why: because (`x`)', ''])),
    '',
    '## Actions',
    '',
    '- none',
    '',
    `sail run ${runId} groomed this ticket.`,
  ].join('\n');
const groom = (runId: string, startedAt: string, extra: JournalEntry[] = []): StoryRun => ({
  runId,
  startedAt,
  entries: [
    entry('worth', { verdict: 'keep' }),
    entry('decide', { summary: 'It is kept. And more.', questions: [question('Which one?'), question('Where?')] }),
    entry('act', { comment: comment(runId, ['Which one?', 'Where?']) }),
    ...extra,
  ],
});

describe("a run's line", () => {
  test("groom: the worth verdict, then the first sentence of decide's summary", () => {
    const run = {
      runId: 'g',
      entries: [entry('worth', { verdict: 'keep' }), entry('decide', { summary: 'Kept: ready. Not this.' })],
    };
    expect(storyLine(run)).toBe('keep: Kept: ready.');
  });

  test("groom with no worth call gives decide's first sentence alone", () => {
    expect(storyLine({ runId: 'g', entries: [entry('decide', { summary: 'Done here. More.' })] })).toBe('Done here.');
  });

  test('factory: the planned count, the commit range and the pull request', () => {
    const run = {
      runId: 'f',
      entries: [
        entry('load-plan', { plan: { tasks: [{}, {}, {}] } }),
        entry('implement', {
          tasks: [
            { id: 'T1', commit: '1234567890abcdef' },
            { id: 'T2', commit: 'fedcba0987654321' },
          ],
        }),
        entry('open', { number: 9 }),
      ],
    };
    expect(storyLine(run)).toBe('3 tasks, 12345678..fedcba09, opened PR #9');
  });

  test('factory with one commit gives it alone, and with no plan counts the implemented tasks across calls', () => {
    const run = {
      runId: 'f',
      entries: [
        entry('implement', { tasks: [{ id: 'T1', commit: 'aaaaaaaa11' }] }, 1),
        entry(
          'implement',
          {
            tasks: [
              { id: 'T1', commit: 'aaaaaaaa11' },
              { id: 'T2', commit: 'aaaaaaaa11' },
            ],
          },
          2,
        ),
      ],
    };
    expect(storyLine(run)).toBe('2 tasks, aaaaaaaa');
  });

  test('factory: the range runs from the first to the last task with a commit, past tasks and calls with none', () => {
    const run = {
      runId: 'f',
      entries: [
        entry(
          'implement',
          {
            tasks: [
              { id: 'T0', commit: null },
              { id: 'T1', commit: '1111111111' },
              { id: 'T2', commit: '2222222222' },
              { id: 'T3', commit: null },
            ],
          },
          1,
        ),
        entry('implement', { tasks: [] }, 2),
      ],
    };
    expect(storyLine(run)).toBe('4 tasks, 11111111..22222222');
  });

  test('review: the distinct findings fixed in order, then the stop reason', () => {
    const run = {
      runId: 'r',
      stopReason: 'workflow_failed',
      entries: [
        entry('judge', {}),
        entry(
          'fix',
          {
            fixes: [
              { finding: 'R1', commit: 'a1' },
              { finding: 'R4', commit: 'a2' },
            ],
          },
          1,
        ),
        entry(
          'fix',
          {
            fixes: [
              { finding: 'R1', commit: 'a3' },
              { finding: 'R2', commit: 'a4' },
            ],
          },
          2,
        ),
      ],
    };
    expect(storyLine(run)).toBe('3 findings fixed (R1, R4, R2); workflow_failed');
  });

  test('review: a finding the fix stage listed with no commit is not counted as fixed', () => {
    const run = {
      runId: 'r',
      stopReason: 'workflow_failed',
      entries: [
        entry('judge', {}),
        entry('fix', { fixes: [{ finding: 'R1', commit: 'a1' }, { finding: 'R2', commit: null }, { finding: 'R3' }] }),
      ],
    };
    expect(storyLine(run)).toBe('1 finding fixed (R1); workflow_failed');
  });

  test('review with no fixes and no stop reason gives "no findings fixed"', () => {
    expect(storyLine({ runId: 'r', entries: [entry('judge', {})] })).toBe('no findings fixed');
  });

  test('a run whose implement output has no tasks, with no plan, has no line rather than "0 tasks"', () => {
    const run: StoryRun = { runId: 'FAKE-1-x', entries: [entry('implement', { summary: 'implemented' })] };
    expect(storyLine(run)).toBeUndefined();
    expect(foldStory('FAKE-1', [run]).lines).toEqual({});
  });

  test('a run whose journal holds none of the stages has no line', () => {
    expect(storyLine({ runId: 'x', entries: [entry('spec', { summary: 'a' })] })).toBeUndefined();
    expect(storyLine({ runId: 'x', entries: [] })).toBeUndefined();
  });

  test('a line over 240 characters is cut at a word with an ellipsis', () => {
    const words = Array.from({ length: 80 }, (_, at) => `word${at}`).join(' ');
    const line = storyLine({ runId: 'g', entries: [entry('decide', { summary: words })] }) ?? '';
    expect(line.length).toBeLessThanOrEqual(LINE_MAX);
    expect(line.endsWith('…')).toBe(true);
    expect(words.startsWith(line.slice(0, -1))).toBe(true);
    expect(words[line.length - 1]).toBe(' ');
  });
});

describe('the questions groom asked', () => {
  const later = (answers: unknown, asked = true): StoryRun => ({
    runId: 'g2',
    startedAt: '2026-12-17T08:00:00.000Z',
    entries: [entry('decide', { summary: 's', questions: [] }), entry('rulings', { asked, threshold: 0.6, answers })],
  });

  test("a later groom run's rulings settle the questions at or over the threshold, and the rest stay open", () => {
    const story = foldStory('T', [
      groom('g1', '2026-12-16T08:00:00.000Z'),
      later([
        { id: 'Q1', yes: 0.9 },
        { id: 'Q2', yes: 0.3 },
      ]),
    ]);
    expect(story.questions).toEqual([
      { ask: 'Which one?', runId: 'g1', settled: 'ruled' },
      { ask: 'Where?', runId: 'g1', settled: 'open' },
    ]);
  });

  test('with no later groom run, every question is open', () => {
    expect(foldStory('T', [groom('g1', '2026-12-16T08:00:00.000Z')]).questions.map((each) => each.settled)).toEqual([
      'open',
      'open',
    ]);
  });

  test('a later run whose rulings asked nothing settles nothing, however high the answers', () => {
    const story = foldStory('T', [groom('g1', '2026-12-16T08:00:00.000Z'), later([{ id: 'Q1', yes: 0.99 }], false)]);
    expect(story.questions.map((each) => each.settled)).toEqual(['open', 'open']);
  });

  test("a groom run with none from decide lists the planner's, as its comment posted them", () => {
    const run: StoryRun = {
      runId: 'g1',
      startedAt: '2026-12-16T08:00:00.000Z',
      entries: [
        entry('decide', { summary: 's', questions: [] }),
        entry('plan', { questions: [question('Plan?')] }),
        entry('act', { comment: comment('g1', ['Plan?']) }),
      ],
    };
    expect(foldStory('T', [run]).questions).toEqual([{ ask: 'Plan?', runId: 'g1', settled: 'open' }]);
  });

  test('questions the judge confirmed but an action kept off the comment are not listed', () => {
    const run: StoryRun = {
      runId: 'g1',
      startedAt: '2026-12-16T08:00:00.000Z',
      entries: [
        entry('decide', { summary: 's', questions: [question('Which one?')] }),
        entry('act', { comment: comment('g1', []) }),
      ],
    };
    expect(foldStory('T', [run]).questions).toEqual([]);
  });

  test('a groom run with no act call, or whose comment is a URL, lists none', () => {
    const runs: StoryRun[] = [
      { runId: 'g1', entries: [entry('decide', { summary: 's', questions: [question('Which one?')] })] },
      {
        runId: 'g2',
        entries: [
          entry('decide', { summary: 's', questions: [question('Which one?')] }),
          entry('act', { comment: 'https://linear.app/x/issue/T-1' }),
        ],
      },
    ];
    expect(foldStory('T', runs).questions).toEqual([]);
  });

  test('the later run is the next by start time whatever order the runs come in', () => {
    const story = foldStory('T', [later([{ id: 'Q1', yes: 0.9 }]), groom('g1', '2026-12-16T08:00:00.000Z')]);
    expect(story.questions[0]?.settled).toBe('ruled');
  });
});

describe('ticketStory over the fixtures', () => {
  test("ADW-653's three runs give their lines, keyed by run id, and no questions", () => {
    machine = seedAdw653();
    const repo = index(machine.registryDir)[0];
    if (repo === undefined) throw new Error('no repository');
    expect(ticketStory(repo, 'ADW-653')).toEqual({
      ticketKey: 'ADW-653',
      lines: {
        [ADW_653_RUNS[0]]:
          'keep: ADW-653 is kept and ready to plan: it is slice 2 of 3 of ADW-609, nothing it asks for exists in the repository yet (no review replay under .sail or src), and its labels (feature, core) are right.',
        [ADW_653_RUNS[1]]: '5 tasks, 9ed836aa..34260645, opened PR #404',
        [ADW_653_RUNS[2]]: '2 findings fixed (R1, R4); workflow_failed',
      },
      questions: [],
    });
  });

  test('the ticket fixture, whose journals hold none of the stages, gives no line and no question', () => {
    machine = seedTicket();
    const repo = index(machine.registryDir)[0];
    if (repo === undefined) throw new Error('no repository');
    expect(ticketStory(repo, 'FAKE-7001')).toEqual({ ticketKey: 'FAKE-7001', lines: {}, questions: [] });
  });

  test('a run whose journal is missing or malformed has no line, and the others keep theirs', () => {
    machine = seedAdw653();
    const clone = machine.clones[0];
    if (clone === undefined) throw new Error('no clone');
    const runs = join(clone.clone, '.sail-runs');
    rmSync(join(runs, ADW_653_RUNS[0], 'journal.ndjson'));
    writeFileSync(join(runs, ADW_653_RUNS[1], 'journal.ndjson'), 'not json\n');
    mkdirSync(join(runs, ADW_653_RUNS[2], 'x'), { recursive: true });
    const repo = index(machine.registryDir)[0];
    if (repo === undefined) throw new Error('no repository');
    expect(Object.keys(ticketStory(repo, 'ADW-653').lines)).toEqual([ADW_653_RUNS[2]]);
  });
});
