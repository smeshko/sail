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
