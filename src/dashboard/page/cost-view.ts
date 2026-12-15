// The Cost view's centre: the open repository's cost report, drawn from the one the server's cost route answers, the
// figures `sail cost` prints. A window button reads the report again for its window; refresh reads it again.
import type { CostReport } from '../../engine/cost';
import { cost } from './format';
import { html, type SafeHtml } from './html';
import { COST_WINDOWS, type UiState } from './ui-state';

/** What the page holds of a repository's cost report: its window, and the answer once it came. */
export interface CostState {
  repo: string;
  since: string;
  state: 'loading' | 'loaded' | 'failed';
  report?: CostReport;
  message?: string;
}

const percent = (share: number) => `${Math.round(share * 100)}%`;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
const day = (iso: string | undefined) => (iso === undefined ? '?' : iso.slice(0, 10));

const head = (repo: string, ui: Pick<UiState, 'costSince'>): SafeHtml =>
  html`<div class="d-h cost-h"><div class="h-row"><span class="d-title">Cost</span><span class="c">${repo}</span><span class="cost-win">${COST_WINDOWS.map(
    (window) =>
      html`<button class="wf-act" type="button" data-action="cost-since" data-since="${window}" aria-pressed="${ui.costSince === window ? 'true' : 'false'}">${window}</button>`,
  )}<button class="wf-act" type="button" data-action="cost-refresh">refresh</button></span></div></div>`;

const stat = (value: string, label: string): SafeHtml =>
  html`<div class="stat"><b>${value}</b><span>${label}</span></div>`;

const grid = (header: readonly string[], rows: readonly (readonly string[])[], name: string): SafeHtml =>
  html`<table class="cost-t ${name}"><thead><tr>${header.map((cell, at) => html`<th class="${at === 0 ? 'l' : 'r'}">${cell}</th>`)}</tr></thead><tbody>${rows.map(
    (row) => html`<tr>${row.map((cell, at) => html`<td class="${at === 0 ? 'l' : 'r'}">${cell}</td>`)}</tr>`,
  )}</tbody></table>`;

function figures(report: CostReport): SafeHtml {
  if (report.runs === 0)
    return html`<div class="qempty">no runs in this window</div>${
      report.skipped > 0
        ? html`<div class="cost-note">${plural(report.skipped, 'run')} whose events can't be read</div>`
        : ''
    }`;
  const more = report.stagesTotal - report.stages.length;
  return html`<div class="stats totals">${stat(cost(report.totalUsd), 'total')}${stat(
    `${report.runs}`,
    `${report.runs === 1 ? 'run' : 'runs'}, ${day(report.from)} to ${day(report.to)}`,
  )}${stat(`${report.merged.length}`, report.merged.length === 1 ? 'pull request merged' : 'pull requests merged')}${stat(
    report.perMergedUsd === undefined ? 'n/a' : cost(report.perMergedUsd),
    'per merged pull request',
  )}</div><div class="cost-note">merged by sail; a merge made on the code host is not counted</div>${
    report.skipped > 0
      ? html`<div class="cost-note">skipped: ${plural(report.skipped, 'run')} whose events can't be read</div>`
      : ''
  }<div class="cost-sec">workflows</div>${grid(
    ['workflow', 'runs', 'spend', 'share', 'p10', 'p50', 'p90'],
    report.workflows.map((w) => [
      w.workflow,
      `${w.runs}`,
      cost(w.usd),
      percent(w.share),
      cost(w.p10),
      cost(w.p50),
      cost(w.p90),
    ]),
    'by-workflow',
  )}<div class="cost-sec">stages</div>${grid(
    ['stage', 'calls', 'spend', '$/call', 'turns/call'],
    report.stages.map((s) => [
      `${s.workflow} ${s.stage}`,
      `${s.calls}`,
      cost(s.usd),
      cost(s.usdPerCall),
      s.turnsPerCall.toFixed(1),
    ]),
    'by-stage',
  )}${more > 0 ? html`<div class="cost-note">and ${more} more</div>` : ''}<div class="cost-sec">models</div>${grid(
    ['model', 'sessions', 'spend', 'share'],
    report.models.map((m) => [m.model, `${m.sessions}`, cost(m.usd), percent(m.share)]),
    'by-model',
  )}`;
}

/** The centre with a repository's cost report open. */
export function renderCost(repo: string, state: CostState | undefined, ui: Pick<UiState, 'costSince'>): SafeHtml {
  const body =
    state === undefined || state.state === 'loading'
      ? html`<div class="qempty">reading…</div>`
      : state.state === 'failed' || state.report === undefined
        ? html`<div class="code bad">${state.message ?? 'the cost report could not be read'}</div>`
        : figures(state.report);
  return html`<div class="cost">${head(repo, ui)}<div class="cost-body">${body}</div></div>`;
}

/** The status bar with a cost report open: the repository, and once loaded its runs and total. */
export function renderCostStatus(repo: string, state?: CostState): SafeHtml {
  const report = state?.state === 'loaded' ? state.report : undefined;
  return report === undefined
    ? html`<span>Cost · ${repo}</span>`
    : html`<span>Cost · ${repo} · ${plural(report.runs, 'run')} · ${cost(report.totalUsd)}</span>`;
}
