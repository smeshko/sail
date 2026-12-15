// The Cost view's centre: the open repository's cost report, drawn from the one the server's cost route answers.
import { html, type SafeHtml } from './html';
import type { UiState } from './ui-state';

/** The centre with a repository's cost report open. */
export function renderCost(repo: string, _report: undefined, _ui: Pick<UiState, 'costSince'>): SafeHtml {
  return html`<div class="cost"><div class="cost-h"><span class="lh-t">Cost</span><span class="c">${repo}</span></div><div class="qempty">reading…</div></div>`;
}

/** The status bar with a cost report open. */
export function renderCostStatus(repo: string): SafeHtml {
  return html`<span>Cost · ${repo}</span>`;
}
