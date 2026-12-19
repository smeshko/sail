// The Cost view's centre: loading, failed, loaded and empty, and the committed `alpha` report against `costReport()`.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type CostState, renderCost, renderCostStatus } from '../../../src/dashboard/page/cost-view';
import { cost } from '../../../src/dashboard/page/format';
import { initialUi } from '../../../src/dashboard/page/ui-state';
import { type CostReport, costReport } from '../../../src/engine/cost';
import { seedFixtures } from '../../helpers/dashboard';

const ui = (since: 'today' | '7d' | '30d' | 'all' = '30d') => ({ ...initialUi(0), costSince: since });

const REPORT: CostReport = {
  runs: 2,
  skipped: 1,
  totalUsd: 3.5,
  merged: [4],
  perMergedUsd: 3.5,
  workflows: [{ workflow: 'ticket-to-pr', runs: 2, usd: 3.5, share: 1, p10: 1.25, p50: 1.25, p90: 2.25 }],
  stages: [{ workflow: 'ticket-to-pr', stage: 'implement', calls: 3, usd: 2.4, usdPerCall: 0.8, turnsPerCall: 4.5 }],
  stagesTotal: 3,
  models: [{ model: 'claude-sonnet-5', sessions: 4, usd: 3.5, share: 1 }],
  from: '2026-09-25T09:00:00.000Z',
  to: '2026-09-26T09:00:00.000Z',
};
const { perMergedUsd: _, ...withoutPerMerged } = REPORT;
const loaded = (report: CostReport): CostState => ({ repo: 'alpha', since: '30d', state: 'loaded', report });

test('a report still being read says so, with the window buttons', () => {
  const html = renderCost('alpha', { repo: 'alpha', since: '30d', state: 'loading' }, ui()).value;
  expect(html).toContain('reading…');
  expect(html).toContain('data-since="7d" aria-pressed="false">7d</button>');
  expect(html).toContain('data-since="30d" aria-pressed="true">30d</button>');
  expect(html).toContain('data-action="cost-refresh">refresh</button>');
});

test("a failed read draws the server's words", () => {
  const state: CostState = { repo: 'alpha', since: 'all', state: 'failed', message: '--since x is not a duration' };
  expect(renderCost('alpha', state, ui('all')).value).toContain(
    `<div class="code bad">--since x is not a duration</div>`,
  );
});

test('a loaded report draws each figure, the n/a, the cut line and the pressed window', () => {
  const html = renderCost('alpha', loaded(REPORT), ui('7d')).value;
  expect(html).toContain('<b>$3.50</b><span>total</span>');
  expect(html).toContain('<b>2</b><span>runs, 2026-09-25 to 2026-09-26</span>');
  expect(html).toContain('<b>1</b><span>pull request merged</span>');
  expect(html).toContain('<b>$3.50</b><span>per merged pull request</span>');
  expect(html).toContain('merged by sail; a merge made on the code host is not counted');
  expect(html).toContain("skipped: 1 run whose events can't be read");
  expect(html).toContain(
    '<td class="l">ticket-to-pr</td><td class="r">2</td><td class="r">$3.50</td><td class="r">100%</td><td class="r">$1.25</td><td class="r">$1.25</td><td class="r">$2.25</td>',
  );
  expect(html).toContain(
    '<td class="l">ticket-to-pr implement</td><td class="r">3</td><td class="r">$2.40</td><td class="r">$0.80</td><td class="r">4.5</td>',
  );
  expect(html).toContain('and 2 more');
  expect(html).toContain(
    '<td class="l">claude-sonnet-5</td><td class="r">4</td><td class="r">$3.50</td><td class="r">100%</td>',
  );
  expect(html).toContain('data-since="7d" aria-pressed="true">7d</button>');
});

test('the head draws a today window, pressed when it is the window', () => {
  const html = renderCost('alpha', { repo: 'alpha', since: 'today', state: 'loading' }, ui('today')).value;
  expect(html).toContain('data-since="today" aria-pressed="true">today</button>');
  expect(renderCost('alpha', { repo: 'alpha', since: '30d', state: 'loading' }, ui()).value).toContain(
    'data-since="today" aria-pressed="false">today</button>',
  );
});

test('no merged pull request reads n/a, and a report with no run says so', () => {
  const none = renderCost('alpha', loaded({ ...withoutPerMerged, merged: [], skipped: 0 }), ui()).value;
  expect(none).toContain('<b>n/a</b><span>per merged pull request</span>');
  expect(none).toContain('<b>0</b><span>pull requests merged</span>');
  const empty = renderCost('alpha', loaded({ ...REPORT, runs: 0, skipped: 0, totalUsd: 0 }), ui()).value;
  expect(empty).toContain('no runs in this window');
  expect(empty).not.toContain('class="cost-t');
});

test('the status bar names the repository, and once loaded its runs and total', () => {
  expect(renderCostStatus('alpha').value).toBe('<span>Cost · alpha</span>');
  expect(renderCostStatus('alpha', loaded(REPORT)).value).toBe('<span>Cost · alpha · 2 runs · $3.50</span>');
});

test("cost.html in the committed views holds the alpha clone's total as the report gives it", () => {
  const m = seedFixtures();
  try {
    const committed = readFileSync(
      join(import.meta.dir, '..', '..', 'fixtures', 'dashboard', 'views', 'cost.html'),
      'utf8',
    );
    const report = costReport(m.alpha.sailDir);
    expect(report.totalUsd).toBeGreaterThan(0);
    expect(committed).toContain(`<b>${cost(report.totalUsd)}</b><span>total</span>`);
  } finally {
    m.remove();
  }
});
