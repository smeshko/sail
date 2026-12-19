// The run timeline lens's model (ADW-674): a run model and `now` become lanes on the run's time axis, headed blocks
// for a loop iteration and a `run.all` group, and the critical path. It is pure, so the view and its tests read the
// numbers; `run-timeline-view.ts` draws them. The axis runs from the run's start to its end, or to `now` while it runs.
import { duration } from './format';
import { elapsedMs, type RunModel, type StageCard } from './run-model';

/** A bar narrower than this share of the axis is drawn as a tick. */
const TICK_BELOW = 0.5;
/** The calls the critical path names. */
const CRITICAL_CALLS = 3;

export interface Lane {
  key: string;
  kind: StageCard['kind'];
  state: StageCard['state'];
  outcome?: string;
  /** The index of the call in `model.cards`. */
  place: number;
  /** Where the bar starts and how wide it is, in percent of the axis. */
  left: number;
  width: number;
  tick: boolean;
  durationMs?: number;
  costUsd?: number;
}

export interface LaneBlock {
  heading?: string;
  lanes: Lane[];
}

export interface CriticalCall {
  key: string;
  durationMs: number;
  /** Whole percent of the run. */
  share: number;
}

export interface RunTimeline {
  spanMs: number;
  blocks: LaneBlock[];
  critical: CriticalCall[];
}

const clamp = (value: number) => Math.min(100, Math.max(0, value));

/** A call's end: its `stage:end`, else its start plus how long it has run. */
function endOf(card: StageCard, start: number, now: number): number {
  const ended = card.endedAt === undefined ? Number.NaN : Date.parse(card.endedAt);
  if (!Number.isNaN(ended)) return ended;
  return start + (elapsedMs(card, now) ?? 0);
}

function laneOf(card: StageCard, place: number, origin: number, spanMs: number, now: number): Lane | undefined {
  const start = Date.parse(card.startedAt);
  if (Number.isNaN(start)) return undefined;
  const left = clamp(((start - origin) / spanMs) * 100);
  const width = clamp(((Math.max(start, endOf(card, start, now)) - start) / spanMs) * 100);
  const lane: Lane = {
    key: card.key,
    kind: card.kind,
    state: card.state,
    place,
    left,
    width: Math.min(width, 100 - left),
    tick: width < TICK_BELOW,
  };
  if (card.outcome !== undefined) lane.outcome = card.outcome;
  const ms = elapsedMs(card, now);
  if (ms !== undefined) lane.durationMs = ms;
  if (card.costUsd !== undefined) lane.costUsd = card.costUsd;
  return lane;
}

/** The three longest calls on the path: a group counts as its longest member. */
function criticalPath(model: RunModel, now: number, spanMs: number): CriticalCall[] {
  const longest = new Map<string, CriticalCall>();
  const order: string[] = [];
  for (const card of model.cards) {
    const ms = elapsedMs(card, now);
    if (ms === undefined) continue;
    const id = card.group === undefined ? card.key : `all#${card.group}`;
    const best = longest.get(id);
    if (best === undefined) order.push(id);
    if (best === undefined || ms > best.durationMs) {
      longest.set(id, { key: card.key, durationMs: ms, share: Math.round((ms / spanMs) * 100) });
    }
  }
  return order
    .map((id) => longest.get(id) as CriticalCall)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, CRITICAL_CALLS);
}

/** The run's timeline, or undefined while it has no readable start time. */
export function timelineOf(model: RunModel, at: number): RunTimeline | undefined {
  const origin = model.startedAt === undefined ? Number.NaN : Date.parse(model.startedAt);
  if (Number.isNaN(origin)) return undefined;
  const ended = model.endedAt === undefined ? Number.NaN : Date.parse(model.endedAt);
  // An ended run's clock stops at its end, so a call or group that never settled stops growing with it.
  const now = Number.isNaN(ended) ? at : Math.min(at, ended);
  const spanMs = Math.max(1, (Number.isNaN(ended) ? now : ended) - origin);
  const blocks: LaneBlock[] = [];
  let current: string | undefined;
  model.cards.forEach((card, place) => {
    const { iteration } = card;
    const within = iteration === undefined ? '' : `${iteration.loop}#${iteration.iteration}`;
    const group = card.group === undefined ? undefined : model.groups[card.group];
    const id = group === undefined ? within : `${within}/all#${card.group}`;
    const lane = laneOf(card, place, origin, spanMs, now);
    if (id !== current || blocks.length === 0) {
      current = id;
      const loop =
        iteration === undefined ? '' : `${iteration.loop} loop · iteration ${iteration.iteration} of ${iteration.max}`;
      let all = '';
      if (group !== undefined) {
        const started = group.startedAt === undefined ? Number.NaN : Date.parse(group.startedAt);
        const stopped = group.endedAt === undefined ? Number.NaN : Date.parse(group.endedAt);
        const length = Number.isNaN(started) ? undefined : (Number.isNaN(stopped) ? now : stopped) - started;
        const open = group.ended
          ? ''
          : ` · ${model.cards.filter((each) => each.group === card.group && each.state === 'running').length} running`;
        all = `run.all · ${group.keys.length} in parallel · ${duration(length)}${open}`;
      }
      const heading = [loop, all].filter((part) => part !== '').join(' · ');
      blocks.push(heading === '' ? { lanes: [] } : { heading, lanes: [] });
    }
    if (lane !== undefined) blocks[blocks.length - 1]?.lanes.push(lane);
  });
  return {
    spanMs,
    blocks: blocks.filter((block) => block.lanes.length > 0),
    critical: criticalPath(model, now, spanMs),
  };
}
