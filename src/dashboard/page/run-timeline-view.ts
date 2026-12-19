// The run timeline lens drawn (ADW-674): one lane per call, labelled by its key, its bar on the run's time axis with
// the duration and cost beside it, headed blocks for a group and a loop iteration, and the critical path under them.
import { cost, duration } from './format';
import { html, type SafeHtml } from './html';
import type { RunModel } from './run-model';
import { type Lane, timelineOf } from './run-timeline';
import type { UiState } from './ui-state';

const pct = (value: number) => value.toFixed(2);

function laneRow(lane: Lane, ui: UiState): SafeHtml {
  const classes = `tl-lane${lane.place === ui.cursor ? ' cursor' : ''}${lane.key === ui.key ? ' sel' : ''}`;
  const colour = lane.kind === 'agent' || lane.kind === 'script' ? lane.kind : 'other';
  const bar = `tl-bar tl-${colour}${lane.state === 'running' ? ' tl-run' : ''}${lane.outcome === 'error' ? ' tl-err' : ''}`;
  const shape = lane.tick ? `tl-tick ${bar}` : bar;
  return html`<div class="${classes}"><button class="tl-label" type="button" data-action="select-card" data-key="${lane.key}">${lane.key}</button><div class="tl-track"><span class="${shape}" style="left:${pct(lane.left)}%;width:${pct(lane.tick ? 0 : lane.width)}%"></span></div><span class="tl-facts"><b>${duration(lane.durationMs)}</b> <span>${cost(lane.costUsd)}</span></span></div>`;
}

/** The run timeline lens: what `renderRun` draws in place of the cards while the lens is `timeline`. */
export function renderRunTimeline(model: RunModel, ui: UiState, now: number): SafeHtml {
  const timeline = timelineOf(model, now);
  if (timeline === undefined) return html`<div class="tl-none">no start time yet</div>`;
  const path = timeline.critical.map((call) => `${call.key} ${duration(call.durationMs)} ${call.share}%`).join(' · ');
  return html`<div class="tl">${timeline.blocks.map(
    (block) =>
      html`<div class="tlgrp">${block.heading === undefined ? '' : html`<div class="grp-t">${block.heading}</div>`}${block.lanes.map((lane) => laneRow(lane, ui))}</div>`,
  )}<div class="tl-axis"><span>0s</span><span>${duration(timeline.spanMs)}</span></div>${
    path === '' ? '' : html`<div class="tl-crit">critical path · ${path}</div>`
  }</div>`;
}
