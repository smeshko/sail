// The watcher's terminal lines: `<HH:MM:SS> <workflow>  <what>`, one per queue event of a watched workflow, per item
// the dispatch settled, per command the watcher rejected and per error, plus a `watch set:` line for the set.
//
// - The time is local unless a time zone is given, as tests pin UTC.
// - Ticket titles, reasons and messages are provider text: each line is cleaned as the terminal view cleans a segment,
//   so a title can't put an escape code or a line break on the watcher's terminal.
// - Colour only on a terminal: the time dim, errors and parked items red. Piped, the lines are plain.
// - Durations read as the terminal view's do (`30.0s`, `5m 0s`).
import { createScreen, type Line, type Tty } from '../events/consumers/screen';
import { formatDuration } from '../events/consumers/terminal';
import type { QueueEvent } from '../events/types';
import type { Settled } from './dispatch';
import type { QueueItem } from './queue-store';

/** One line before it is formatted: when, for which workflow, what, and whether it calls for attention. */
export interface WatchLine {
  at: Date;
  /** Left out for a line about the watcher itself, such as the watch set. */
  workflow?: string;
  text: string;
  alert?: boolean;
}

/** What a dedup key names an item as: `ticket:FAKE-1` is `FAKE-1`, `pr:12@abc1234` is `#12@abc1234`, and `tick:sweep@<dueAt>` is `tick <dueAt>`. */
const keyOf = (dedupKey: string) =>
  dedupKey
    .replace(/^ticket:/, '')
    .replace(/^pr:/, '#')
    .replace(/^tick:[^@]*@/, 'tick ');

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** What `event` says: its line, or nothing for a poll that found nothing new, unless it follows a failed poll. */
function textOf(event: QueueEvent, afterError: boolean): { text: string; alert?: boolean } | undefined {
  switch (event.type) {
    case 'watch:added':
      return {
        text: `watching: ${event.label === '' ? '' : `label ${event.label}, `}every ${formatDuration(event.everyMs)}, at most ${event.maxConcurrentRuns} at once`,
      };
    case 'watch:removed':
      return { text: 'unwatched' };
    case 'queue:polled':
      if (event.found === 0 && event.added === 0 && !afterError) return undefined;
      if (event.kind === 'tick') return { text: `tick due: ${event.added} queued` };
      return { text: `polled ${event.label}: ${event.found} found, ${event.added} queued` };
    case 'queue:item_added':
      return { text: `${keyOf(event.dedupKey)} queued: ${event.title}` };
    case 'queue:dispatched':
      return {
        text: `${keyOf(event.dedupKey)} dispatched as run ${event.run}, attempt ${event.attempt}, pid ${event.pid}`,
      };
    case 'queue:skipped_leased':
      return { text: `${keyOf(event.dedupKey)} waits: its branch ${event.branch} is leased by run ${event.heldBy}` };
    case 'queue:dropped':
      return { text: `${keyOf(event.dedupKey)} dropped: ${event.reason}` };
    case 'queue:parked':
      return {
        text: `${keyOf(event.dedupKey)} parked after ${plural(event.attempts, 'attempt')}: ${event.reason}`,
        alert: true,
      };
    case 'queue:error': {
      const code = event.code === undefined ? '' : ` ${event.code}`;
      const next = event.paused ? 'polling paused' : `next poll in ${formatDuration(event.retryInMs ?? 0)}`;
      return { text: `error: ${event.adapter}${code}: ${event.message}; ${next}`, alert: true };
    }
    case 'run:adopted':
      return { text: `${keyOf(event.dedupKey)} adopted: run ${event.run}, pid ${event.pid}` };
    case 'run:resumed': {
      const { from } = event;
      const was = from.status === 'suspended' ? `suspended ${from.stopReason}` : from.status;
      return { text: `${keyOf(event.dedupKey)} resumed: run ${event.run} (was ${was}), pid ${event.pid}` };
    }
    case 'queue:requeued':
      return { text: `${keyOf(event.dedupKey)} requeued: ${event.reason}` };
    case 'queue:moved': {
      const place = event.before !== undefined ? `before ${keyOf(event.before)}` : `after ${keyOf(event.after ?? '')}`;
      return { text: `${keyOf(event.dedupKey)} moved ${place}: ${event.reason}` };
    }
    case 'queue:waiting':
      return {
        text: `${keyOf(event.dedupKey)} waits on ${event.on.join(', ')}: its prerequisites are not Done or Canceled`,
      };
    case 'queue:held':
      if (event.dedupKey !== undefined) {
        return { text: `${keyOf(event.dedupKey)} held until ${event.until ?? ''}: ${event.reason}`, alert: true };
      }
      return {
        text: `dispatch held${event.until === undefined ? '' : ` until ${event.until}`}: ${event.reason}`,
        alert: true,
      };
    case 'queue:released':
      return { text: event.dedupKey === undefined ? 'dispatch released' : `${keyOf(event.dedupKey)} released` };
    default: {
      const unknown: never = event;
      return unknown;
    }
  }
}

/** The line of a queue event, or undefined when it prints none. `afterError` says the workflow's last poll failed. */
export function queueLine(event: QueueEvent, afterError = false): WatchLine | undefined {
  const said = textOf(event, afterError);
  return said === undefined ? undefined : { at: new Date(event.ts), workflow: event.workflow, ...said };
}

/** The line of an item the dispatch settled. A parked item has none: its `queue:parked` says so. */
export function settledLine(workflow: string, settled: Settled, at: Date): WatchLine | undefined {
  const { runId } = settled;
  const { pr, tick } = settled;
  const ticketKey =
    tick !== undefined
      ? `tick ${tick.dueAt}`
      : pr === undefined
        ? settled.ticketKey
        : `#${pr.number}@${pr.headSha.slice(0, 7)}`;
  if (settled.outcome === 'done') return { at, workflow, text: `${ticketKey} done: run ${runId} completed` };
  if (settled.outcome === 'parked') return undefined;
  const due = settled.retryAt === undefined ? 0 : Math.max(0, Date.parse(settled.retryAt) - at.getTime());
  return { at, workflow, text: `${ticketKey} failed: ${settled.reason}; due again in ${formatDuration(due)}` };
}

/** The line of an error: a command the watcher rejected, or anything that went wrong in a tick. */
export function errorLine(workflow: string | undefined, error: unknown, at: Date): WatchLine {
  const message = error instanceof Error ? error.message : String(error);
  return { at, ...(workflow === undefined ? {} : { workflow }), text: `error: ${message}`, alert: true };
}

/** The line of the worktrees of ended runs a starting watcher swept. */
export function sweptLine(count: number, at: Date): WatchLine {
  return { at, text: `swept ${plural(count, 'worktree')} of ended runs` };
}

/** The line of a scheduled workflow whose tick item has held its schedule for over twice its `every`. */
export function stalledLine(workflow: string, item: QueueItem, everyMs: number, since: string, at: Date): WatchLine {
  return {
    at,
    workflow,
    text: `schedule stalled: no tick queued for over twice its every of ${formatDuration(everyMs)}, since ${since}; held by ${keyOf(item.dedupKey)} (${item.state})`,
    alert: true,
  };
}

/** The line of the watch set as it is now. */
export function setLine(workflows: readonly string[], at: Date): WatchLine {
  const text = workflows.length === 0 ? 'watch set: empty; the watcher stops' : `watch set: ${workflows.join(', ')}`;
  return { at, text };
}

export interface FormatOptions {
  /** Present when the lines go to an interactive terminal: colour. */
  tty?: Tty;
  /** The time zone the time is shown in: the system's when left out. */
  timeZone?: string;
}

/** Formats each line as `<HH:MM:SS> <workflow>  <text>\n`, cleaned, and coloured only on a terminal. */
export function formatLines(options: FormatOptions = {}): (line: WatchLine) => string {
  const clock = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    ...(options.timeZone === undefined ? {} : { timeZone: options.timeZone }),
  });
  return (line) => {
    let out = '';
    const screen = createScreen({
      write: (text) => {
        out += text;
      },
      ...(options.tty === undefined ? {} : { tty: options.tty }),
    });
    const segments: Line = [
      ['dim', clock.format(line.at)],
      line.workflow === undefined ? ' ' : ` ${line.workflow}  `,
      line.alert ? ['red', line.text] : line.text,
    ];
    screen.print(segments);
    return out;
  };
}
