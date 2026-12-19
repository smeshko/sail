// The ticket view's markup, over the ticket fixture's model: its four rows, its totals, where the ticket stands, and
// that what a ticket or run wrote is drawn escaped.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { index } from '../../../src/dashboard/files';
import { type ListRepo, listRepos } from '../../../src/dashboard/page/index-model';
import { ticketId, ticketView } from '../../../src/dashboard/page/ticket-model';
import { renderTicket, renderTicketStatus } from '../../../src/dashboard/page/ticket-view';
import { initialUi } from '../../../src/dashboard/page/ui-state';
import { type DenseMachine, seedTicket, TICKET_KEY, TICKET_RUNS } from '../../helpers/dashboard';

let machine: DenseMachine;
beforeEach(() => {
  machine = seedTicket();
});
afterEach(() => machine.remove());

const NOW = Date.parse('2026-10-01T12:00:00.000Z');
const repos = (): ListRepo[] => listRepos(index(machine.registryDir), NOW);
const model = (list: ListRepo[] = repos()) => {
  const view = ticketView(list, ticketId('ticket', TICKET_KEY));
  if (view === undefined) throw new Error('no ticket');
  return view;
};
const draw = (list?: ListRepo[]) => renderTicket(model(list), initialUi(0), NOW).value;
/** The text of the first element with class `name`. */
const textOf = (page: string, name: string) =>
  new RegExp(`class="${name}[^"]*">(.*?)</(?:b|span)>`, 's').exec(page)?.[1];
const withoutMerged = () =>
  repos().map((repo) => ({ ...repo, runs: repo.runs.filter((run) => run.runId !== TICKET_RUNS[3]) }));

test('the ticket view has one select-run row per run, oldest first, with its workflow and cost', () => {
  const page = draw();
  const rows = [...page.matchAll(/<div class="tk-run"([^>]*)>(.*?)<\/div>/gs)];
  expect(rows.map((row) => /data-run="([^"]*)"/.exec(row[1] ?? '')?.[1])).toEqual([...TICKET_RUNS]);
  for (const row of rows) {
    expect(row[1]).toContain('data-action="select-run"');
    expect(row[1]).toContain('data-repo="ticket"');
  }
  expect(rows.map((row) => /class="tk-wf">([^<]*)</.exec(row[2] ?? '')?.[1])).toEqual([
    'groom',
    'ticket-to-pr',
    'review',
    'review',
  ]);
  expect(rows.map((row) => /class="tk-c">([^<]*)</.exec(row[2] ?? '')?.[1])).toEqual([
    '$0.40',
    '$2.15',
    '$1.05',
    '$0.80',
  ]);
  expect(rows[2]?.[2]).toContain('workflow_failed');
  expect(rows[2]?.[2]).toContain('PR #71');
});

test('a run with no stop reason has an empty cell for it, not markup drawn as text', () => {
  const rows = [...draw().matchAll(/<div class="tk-run"([^>]*)>(.*?)<\/div>/gs)].map((row) => row[2] ?? '');
  expect(rows).toHaveLength(4);
  for (const row of rows) expect(row).not.toContain('&lt;');
  expect(rows[0]).toContain('completed</span><span></span><span class="tk-d">');
});

test('the ticket view reads its total cost, total time and that the ticket is merged', () => {
  const page = draw();
  expect(textOf(page, 'tk-cost')).toBe('$4.40');
  expect(textOf(page, 'tk-time')).toBe('56m 50s');
  expect(page).toMatch(/class="tk-standing">.*?merged/s);
});

test('with the merged run left out, the ticket view stands at the latest run: review, failed, its stop reason and message', () => {
  const standing = /<span class="tk-standing">(.*?)<\/span><\/span>/s.exec(draw(withoutMerged()))?.[0] ?? '';
  for (const word of ['review', 'failed', 'workflow_failed', 'handed back: tests failed'])
    expect(standing).toContain(word);
  expect(standing).not.toContain('merged');
});

test('a title or message holding markup is drawn escaped', () => {
  const list = withoutMerged().map((repo) => ({
    ...repo,
    runs: repo.runs.map((run) => ({ ...run, title: 'a <b>bold</b> title', message: 'why <b>not</b>' })),
  }));
  const page = draw(list);
  expect(page).not.toContain('<b>bold</b>');
  expect(page).not.toContain('<b>not</b>');
  expect(page).toContain('a &lt;b&gt;bold&lt;/b&gt; title');
  expect(page).toContain('why &lt;b&gt;not&lt;/b&gt;');
});

test('the status bar names the repository, the ticket, the runs and the cost', () => {
  const line = renderTicketStatus(model()).value;
  expect(line).toContain('ticket › FAKE-7001');
  expect(line).toContain('runs <b>4</b>');
  expect(line).toContain('cost <b>$4.40</b>');
});

import { findRepo } from '../../../src/dashboard/files';
import type { TicketStoryState } from '../../../src/dashboard/page/store';
// The story column (ADW-702): each run's line, and the questions groom asked.
import { type TicketStory, ticketStory } from '../../../src/dashboard/ticket-story';
import { ADW_653_KEY, ADW_653_RUNS, seedAdw653 } from '../../helpers/dashboard';

const loaded = (story: TicketStory): TicketStoryState => ({ id: 'x', state: 'loaded', story });
const rowsOf = (page: string) => [...page.matchAll(/<div class="tk-run"([^>]*)>(.*?)<\/div>/gs)];
const inner = (row: RegExpMatchArray | undefined, name: string) =>
  new RegExp(`class="${name}[^"]*"[^>]*>([^<]*)<`).exec(row?.[2] ?? '')?.[1];

test('over ADW-653 the three rows list their outcome, time, cost and story line, and no questions section', () => {
  const adw = seedAdw653();
  try {
    const list = listRepos(index(adw.registryDir), NOW);
    const view = ticketView(list, ticketId('sail', ADW_653_KEY));
    const entry = findRepo(adw.registryDir, 'sail');
    if (view === undefined || entry === undefined) throw new Error('no ticket');
    const page = renderTicket(view, initialUi(0), NOW, loaded(ticketStory(entry, ADW_653_KEY))).value;
    const rows = rowsOf(page);
    expect(rows.map((row) => /data-run="([^"]*)"/.exec(row[1] ?? '')?.[1])).toEqual([...ADW_653_RUNS]);
    expect(rows.map((row) => inner(row, 'tk-wf'))).toEqual(['groom', 'factory', 'review']);
    expect(rows.map((row) => inner(row, 'pill'))).toEqual(['completed', 'completed', 'failed']);
    expect(rows.map((row) => inner(row, 'tk-d'))).toEqual(['7m 32s', '32m 39s', '31m 1s']);
    expect(rows.map((row) => inner(row, 'tk-c'))).toEqual(['$3.48', '$1.98', '$3.93']);
    const lines = rows.map((row) => inner(row, 'tk-line'));
    expect(lines[0]).toStartWith('keep: ADW-653 is kept and ready to plan');
    expect(lines.slice(1)).toEqual([
      '5 tasks, 9ed836aa..34260645, opened PR #404',
      '2 findings fixed (R1, R4); workflow_failed',
    ]);
    expect(page).not.toContain('tk-qs');
    expect(page).not.toContain('Questions groom asked');
  } finally {
    adw.remove();
  }
});

test('a ruled and an open question are drawn under their heading, and a line and an ask holding markup are escaped', () => {
  const run = TICKET_RUNS[0];
  const page = renderTicket(model(), initialUi(0), NOW, {
    id: 'ticket/FAKE-7001',
    state: 'loaded',
    story: {
      ticketKey: TICKET_KEY,
      lines: { [run]: 'did <b>it</b>' },
      questions: [
        { ask: 'Which <b>one</b>?', runId: run, settled: 'ruled' },
        { ask: 'Where?', runId: run, settled: 'open' },
      ],
    },
  }).value;
  expect(page).toContain('Questions groom asked');
  const asked = [...page.matchAll(/<div class="tk-q">(.*?)<\/div>/gs)].map((each) => each[1] ?? '');
  expect(asked.map((each) => /pill p-pass">([^<]*)</.exec(each)?.[1] ?? /warnchip">([^<]*)</.exec(each)?.[1])).toEqual([
    'answered by a ruling',
    'open',
  ]);
  expect(page).toContain('did &lt;b&gt;it&lt;/b&gt;');
  expect(page).toContain('Which &lt;b&gt;one&lt;/b&gt;?');
  expect(page).not.toContain('<b>it</b>');
  expect(page).not.toContain('<b>one</b>');
});

test('with no story yet, or a story with no lines, the four rows have no line and no questions', () => {
  for (const read of [
    undefined,
    { id: 'ticket/FAKE-7001', state: 'loading' as const },
    loaded({ ticketKey: TICKET_KEY, lines: {}, questions: [] }),
  ]) {
    const page = renderTicket(model(), initialUi(0), NOW, read).value;
    expect(rowsOf(page)).toHaveLength(4);
    expect(page).not.toContain('tk-line');
    expect(page).not.toContain('tk-qs');
  }
});

test('a story that could not be read says so beneath the rows, which are still drawn', () => {
  const page = renderTicket(model(), initialUi(0), NOW, { id: 'x', state: 'failed', message: 'no such run' }).value;
  expect(page).toContain('<div class="tk-story-err">the story could not be read: no such run</div>');
  expect(rowsOf(page)).toHaveLength(4);
});
