// The run flow lens drawn (ADW-675): one column per phase, each call a node with its outcome, and under it the chips of
// what it consumed (`← name · producer`) and produced (`→ name`). A chip with a run file behind it opens that file in the
// drawer; a node selects its card. Every run text goes through `html`, which escapes it.
import { html, type SafeHtml } from './html';
import type { Loaded } from './inspector-view';
import { type FlowChip, type FlowNode, flowOf } from './run-flow';
import type { RunModel } from './run-model';
import { pillOf, type UiState } from './ui-state';

function chip(item: FlowChip): SafeHtml {
  const text =
    item.dir === 'in'
      ? html`← ${item.label}${item.origin === undefined ? '' : html` <span class="d">· ${item.origin}</span>`}`
      : html`→ ${item.label}`;
  const title =
    item.dir === 'out' && item.readers !== undefined ? `read by ${item.readers.join(', ') || 'no call'}` : '';
  if (item.open === undefined) return html`<span class="fl-chip" title="${title}">${text}</span>`;
  return html`<button class="fl-chip" type="button" data-action="open-file" data-name="${item.open.name}" data-path="${item.open.path}" title="${title}">${text}</button>`;
}

function node(item: FlowNode, ui: UiState): SafeHtml {
  const tone = item.stop === undefined ? '' : ` fl-${item.stop.tone}`;
  const classes = `fl-node${item.place === ui.cursor ? ' cursor' : ''}${item.key === ui.key ? ' sel' : ''}${tone}`;
  const state = item.outcome ?? item.state;
  return html`<div class="fl-n"><button class="${classes}" type="button" data-action="select-card" data-key="${item.key}">${item.key} <span class="pill ${pillOf(state)}">${state}</span></button>${
    item.stop === undefined ? '' : html`<div class="fl-stop">${item.stop.reason}</div>`
  }<div class="fl-chips">${item.consumed.map(chip)}${item.produced.map(chip)}</div></div>`;
}

/** The run flow lens: what `renderRun` draws in place of the cards while the lens is `flow`. */
export function renderRunFlow(model: RunModel, ui: UiState, outputs?: Record<string, Loaded<unknown>>): SafeHtml {
  const loaded: Record<string, unknown> = {};
  for (const [key, each] of Object.entries(outputs ?? {})) if (each.state === 'loaded') loaded[key] = each.value;
  const { columns } = flowOf(model, loaded);
  if (columns.length === 0) return html`<div class="fl-none">no calls yet</div>`;
  return html`<div class="fl">${columns.map(
    (column) =>
      html`<div class="fl-col">${column.heading === undefined ? '' : html`<div class="grp-t">${column.heading}</div>`}${column.nodes.map((each) => node(each, ui))}</div>`,
  )}</div>`;
}
