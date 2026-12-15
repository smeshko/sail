// The ticket view: where the centre shows one ticket of one repository in place of a run or queue. Its view header names
// the ticket and where it stands, its totals sum the runs' cost and time, and a row per run, oldest first, selects that
// run. It is drawn from the model alone, so it names no workflow.
import { cost, dayOf, duration, minute } from './format';
import { html, type SafeHtml } from './html';
import type { ListRun } from './index-model';
import { workflowOf } from './index-model';
import type { TicketStanding, TicketTrail } from './ticket-model';
import { pillOf, type UiState } from './ui-state';

const stopChip = (status: string, stopReason: string) =>
  html`<span class="${status === 'failed' ? 'pill p-fail' : 'warnchip'}">${stopReason}</span>`;

/** Where the ticket stands: `merged`, or the latest run's workflow, status and stop reason, and its message. */
function standing(state: TicketStanding): SafeHtml {
  if ('merged' in state) return html`<span class="tk-standing"><span class="pill p-pass">merged</span></span>`;
  return html`<span class="tk-standing"><span class="tk-wf">${state.workflow}</span><span class="pill ${pillOf(state.status)}">${state.status}</span>${
    state.stopReason === undefined ? '' : stopChip(state.status, state.stopReason)
  }${state.message === undefined ? '' : html`<span class="tk-msg">${state.message}</span>`}</span>`;
}

/** What names the run in its row: its pull request, or its id. */
const nameOf = (run: ListRun) => (run.pr === undefined ? run.runId : `PR #${run.pr}`);

function runRow(run: ListRun, at: number, repo: string, tz: number): SafeHtml {
  const day = dayOf(run.startedAt, tz);
  return html`<div class="tk-run" role="button" tabindex="0" data-action="select-run" data-repo="${repo}" data-run="${run.runId}" data-subject="run"><span class="tk-n">${at + 1}</span><span class="tk-wf">${workflowOf(run)}</span><span class="tk-id" title="${run.runId}">${nameOf(run)}</span><span class="tk-at">${day === undefined ? '' : `${day} ${minute(run.startedAt, tz)}`}</span><span class="pill ${pillOf(run.status)}">${run.status}</span>${
    run.stopReason === undefined ? '<span></span>' : stopChip(run.status, run.stopReason)
  }<span class="tk-d">${duration(run.durationMs)}</span><span class="tk-c">${cost(run.costUsd)}</span></div>`;
}

/** The ticket view: its view header, its totals, and one row per run. `now` is accepted for the draw loop's sake. */
export function renderTicket(trail: TicketTrail, ui: UiState, _now: number): SafeHtml {
  return html`<div class="d-h run-h"><div class="h-row"><span class="d-title">${trail.ticketKey}</span>${
    trail.title === undefined ? '' : html`<span class="tk-title">${trail.title}</span>`
  }</div><div class="h-row">${standing(trail.standing)}</div></div>
<div class="run-b">
<div class="stats totals">
<div class="stat"><b class="tk-cost">${cost(trail.costUsd)}</b><span>total cost</span></div>
<div class="stat"><b class="tk-time">${duration(trail.durationMs)}</b><span>total time</span></div>
<div class="stat"><b>${trail.runs.length}</b><span>runs</span></div>
</div>
<div class="tk-runs">${trail.runs.map((run, at) => runRow(run, at, trail.repo, ui.tz))}</div>
</div>`;
}

/** The status bar's line for the open ticket view. */
export function renderTicketStatus(trail: TicketTrail): SafeHtml {
  return html`<span>${trail.repo} › ${trail.ticketKey}</span><span>runs <b>${trail.runs.length}</b></span><span>cost <b>${cost(trail.costUsd)}</b></span>`;
}
