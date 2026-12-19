// The ticket view: where the centre shows one ticket of one repository in place of a run or queue. Its view header names
// the ticket and where it stands, its totals sum the runs' cost and time, and a row per run, oldest first, selects that
// run. It is drawn from the model alone, so it names no workflow.
import { cost, dayOf, duration, minute } from './format';
import { html, type SafeHtml } from './html';
import type { ListRun } from './index-model';
import { workflowOf } from './index-model';
import type { TicketStoryState } from './store';
import type { TicketStanding, TicketView } from './ticket-model';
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

function runRow(run: ListRun, at: number, repo: string, tz: number, line: string | undefined): SafeHtml {
  const day = dayOf(run.startedAt, tz);
  return html`<div class="tk-run" role="button" tabindex="0" data-action="select-run" data-repo="${repo}" data-run="${run.runId}" data-subject="run"><span class="tk-n">${at + 1}</span><span class="tk-wf">${workflowOf(run)}</span><span class="tk-id" title="${run.runId}">${nameOf(run)}</span><span class="tk-at">${day === undefined ? '' : `${day} ${minute(run.startedAt, tz)}`}</span><span class="pill ${pillOf(run.status)}">${run.status}</span>${
    run.stopReason === undefined ? html`<span></span>` : stopChip(run.status, run.stopReason)
  }<span class="tk-d">${duration(run.durationMs)}</span><span class="tk-c">${cost(run.costUsd)}</span>${
    line === undefined ? '' : html`<span class="tk-line" title="${line}">${line}</span>`
  }</div>`;
}

/** The questions groom asked a person, each with whether a later groom run's rulings answered it; nothing when it asked none. */
function questions(read: TicketStoryState | undefined): SafeHtml | string {
  if (read?.state === 'failed')
    return html`<div class="tk-story-err">the story could not be read: ${read.message ?? ''}</div>`;
  const asked = read?.story?.questions ?? [];
  if (asked.length === 0) return '';
  return html`<div class="tk-qs"><div class="tk-qh">Questions groom asked</div>${asked.map(
    (each) =>
      html`<div class="tk-q"><span class="tk-ask">${each.ask}</span>${
        each.settled === 'ruled'
          ? html`<span class="pill p-pass">answered by a ruling</span>`
          : html`<span class="warnchip">open</span>`
      }</div>`,
  )}</div>`;
}

/**
 * The ticket view: its view header, its totals, and one row per run with the line of what it decided or did, then the
 * questions groom asked. `read` is the story as the page holds it for this ticket. `now` is accepted for the draw loop's sake.
 */
export function renderTicket(view: TicketView, ui: UiState, _now: number, read?: TicketStoryState): SafeHtml {
  return html`<div class="d-h run-h"><div class="h-row"><span class="d-title">${view.ticketKey}</span>${
    view.title === undefined ? '' : html`<span class="tk-title">${view.title}</span>`
  }</div><div class="h-row">${standing(view.standing)}</div></div>
<div class="run-b">
<div class="stats totals">
<div class="stat"><b class="tk-cost">${cost(view.costUsd)}</b><span>total cost</span></div>
<div class="stat"><b class="tk-time">${duration(view.durationMs)}</b><span>total time</span></div>
<div class="stat"><b>${view.runs.length}</b><span>runs</span></div>
</div>
<div class="tk-runs">${view.runs.map((run, at) => runRow(run, at, view.repo, ui.tz, read?.story?.lines[run.runId]))}</div>
${questions(read)}
</div>`;
}

/** The status bar's line for the open ticket view. */
export function renderTicketStatus(view: TicketView): SafeHtml {
  return html`<span>${view.repo} › ${view.ticketKey}</span><span>runs <b>${view.runs.length}</b></span><span>cost <b>${cost(view.costUsd)}</b></span>`;
}
