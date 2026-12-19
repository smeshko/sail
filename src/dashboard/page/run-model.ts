// A run's events folded into what the run view shows: one stage card per call, in the order calls start, then a pending
// card for each roster stage not called yet, in the roster's order. Nothing here names a stage: the roster in
// `run:start` is the only stage list, so a workflow with a stage the page has never seen shows it with no page change.
//
// The fold is fed by events only, so a replay and a live follow build the same model. It is defensive: events come from
// a file nothing re-validates on read, so every field is checked before use. An event whose fields don't fit is counted
// as unreadable, and a type the fold doesn't handle is counted on its card, or on the run when it has none. Nothing
// here throws.
//
// A group's `all:start` lists it in `groups`, once however often a resume reports it, and each call that starts while it
// is open and is one of its keys carries its index, so the view can put the group's cards side by side.
//
// Each card keeps what it consumed, the `consumed` map of its start and its `input:materialised` events, each pair once.
//
// Each card keeps its timeline: its thinking, messages, steps, later tries, script commands and tool calls, in order. A
// tool call's end and denial find their start on the same card, so calls running side by side may share an id.
import type { RosterEntry } from '../../engine/roster';
import type { SailEvent } from '../../events/types';
import { text } from './html';

export type CardKind = 'agent' | 'script' | 'stage' | 'builtin';

/** A tool call the step's permissions refused, with the command it asked for when its `tool:start` said. */
export interface Denial {
  seq: number;
  ts: string;
  callId: string;
  tool: string;
  rule: string;
  /** The step's permissions under `rule`. */
  permissions: Record<string, unknown>;
  reason: string;
  command?: string;
}

/** A file a call produced or validated. */
export interface CardFile {
  name: string;
  path?: string;
  bytes?: number;
  sha256?: string;
  ok?: boolean;
  checks?: string[];
}

export interface CardStep {
  step: string;
  index: number;
  of: number;
  kind: string;
  harness?: string;
  /** The step's latest try ran on a backup of its model alias. */
  backup?: true;
  outcome?: string;
}

/** A tool call on a timeline: running until its `tool:end`, which says how it ended and what it returned. */
export interface TimelineTool {
  kind: 'tool';
  ts: string;
  callId: string;
  tool: string;
  input: unknown;
  status: 'running' | 'completed' | 'failed' | 'denied';
  durationMs?: number;
  result?: string;
  denial?: { rule: string; reason: string };
}

/** A script's command on a timeline, with its exit once it has one: its duration, and its code or the signal that ended it. */
export interface TimelineScript {
  /** The step named by the command's event key, absent for a single-step call. */
  step?: string;
  kind: 'script';
  ts: string;
  command: string;
  durationMs?: number;
  code?: number;
  signal?: string;
  outcome?: string;
}

/** One entry of a call's timeline, in the order its events came. */
export type TimelineEntry =
  | { kind: 'thinking' | 'message'; ts: string; text: string }
  | { kind: 'try'; ts: string; try: number }
  | { kind: 'step'; ts: string; step: string; index: number; of: number }
  | { kind: 'queued'; ts: string; exclusive: string; holder: string }
  | TimelineTool
  | TimelineScript;

/** A count of tokens, by kind. */
export interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
}

const noTokens = (): Tokens => ({ input: 0, output: 0, cacheRead: 0 });

/** One turn's cumulative usage within its session, the latest update of that turn. */
export interface TurnUsage {
  /** Which harness session of the card it belongs to, counting from 0. */
  session: number;
  turn: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  costUsdSoFar: number;
  /** The card's timeline length when the turn's latest update arrived: where the turn ends, since a subagent's update comes mid-turn. */
  at: number;
}

/** What a call's harness sessions have spent: the ended ones in all, and the one still going. */
interface Sessions {
  costEnded: number;
  costLive: number;
  tokensEnded: Tokens;
  tokensLive: Tokens;
  turnsEnded: number;
  turnLive: number;
  toolsEnded: number;
  toolsLive: number;
  /** Whether any session started, or any usage was reported. */
  seen: boolean;
  /** How many sessions started before the live one, from 0. */
  session: number;
}

/** One input a call was bound to, and where it came from: a run file, a result pointer, `workflow` or the like. */
export interface CardInput {
  binding: string;
  from: string;
}

/** What a try's prompt was made of: its `prompt:rendered`, with the fields an older run lacks left out. */
export interface CardPrompt {
  /** `prompt.md`, relative to the run directory. */
  path: string;
  untrusted: number;
  conventions: string[];
  /** The step names a system file. */
  system?: true;
  bytes?: number;
  parts?: { kind: string; name: string; bytes: number; untrusted: number }[];
  /** The stage's unrendered prompt, relative to the run directory. */
  source?: string;
}

/** One call's card. */
export interface StageCard {
  key: string;
  stage: string;
  call: number;
  kind: CardKind;
  state: 'running' | 'settled';
  outcome?: string;
  tries: number;
  model?: string;
  /** The named harness it ran on; absent for the default. */
  harness?: string;
  /** Its latest try ran on a backup of its model alias. */
  backup?: true;
  /** The reasoning effort it ran at; absent when its step sets none. */
  effort?: string;
  startedAt: string;
  /** The `ts` of the `stage:end` or `intake:end` that settled it; absent while a try runs. */
  endedAt?: string;
  durationMs?: number;
  costUsd?: number;
  turns?: number;
  /** The tokens its sessions used, once any reported usage. */
  tokens?: Tokens;
  toolCalls: number;
  denials: Denial[];
  files: CardFile[];
  /** What the call consumed, from its start's `consumed` and its `input:materialised` events, each pair once. */
  consumed: CardInput[];
  errors?: { reason: string; message: string }[];
  steps: CardStep[];
  /** The loop iteration open when the call started, the innermost when loops nest. */
  iteration?: { loop: string; iteration: number; max: number };
  /** The index in `groups` of the group the call ran in. */
  group?: number;
  resultPath?: string;
  /** What its latest try's prompt was made of, from `prompt:rendered`. */
  prompt?: CardPrompt;
  /** Its latest session, from `harness:session_start`. */
  session?: { id: string; adapter: string };
  /** The inputs it consumed, by binding, the latest try's `from` winning. */
  inputs: { binding: string; from: string }[];
  /** Whether its latest try's output validated, and the messages when it didn't. */
  validation?: { ok: boolean; messages: string[] };
  /** The call's last agent message. */
  message?: string;
  /** One record per turn of its sessions, in order. */
  turnUsage: TurnUsage[];
  /** One record per session that reported the provider's own total, which is no turn. */
  usageTotals: TurnUsage[];
  /** What the call did, in order: its thinking, messages, steps, tries, tool calls and script commands. */
  timeline: TimelineEntry[];
  /** How many events carried its key. */
  events: number;
  /** Event types the fold doesn't handle, by type. */
  other: Record<string, number>;
  sessions: Sessions;
}

/** A roster stage the run hasn't called yet. */
export interface PendingCard {
  stage: string;
  kind: 'agent' | 'script' | 'stage';
  model?: string;
  harness?: string;
  effort?: string;
}

export interface Roster {
  intake: RosterEntry & { name: string };
  stages: Record<string, RosterEntry>;
}

type RunStart = Extract<SailEvent, { type: 'run:start' }>;

export interface RunModel {
  runId?: string;
  /** `name@version`. */
  workflow?: string;
  source?: RunStart['source'];
  /** The run a seeded run reused calls from. */
  fromRun?: string;
  startedAt?: string;
  budget?: { maxUsd?: number; maxMinutes?: number };
  roster?: Roster;
  /** The run's ticket, from the intake's `ticket:fetched`. */
  ticket?: { ticketKey: string; title: string; url: string };
  cards: StageCard[];
  pending: PendingCard[];
  loops: Record<string, { iteration: number; max: number; exited?: 'break' | 'exceeded' }>;
  /** The loops open now, innermost last. */
  openLoops: string[];
  /** Each group, in the order its first `all:start` came: its keys in declaration order, and whether it has ended. */
  groups: { keys: string[]; ended: boolean; startedAt?: string; endedAt?: string }[];
  end?: { status: string; stopReason?: string; message?: string };
  /** The `ts` of the `run:end` in `end`. */
  endedAt?: string;
  pr?: { number: number; url: string };
  /** The intake's key, once its call started. */
  intakeKey?: string;
  lastSeq: number;
  /** Events whose fields don't fit their type. */
  unreadable: number;
  /** Types the fold doesn't handle, on events with no card, by type. */
  other: Record<string, number>;
}

/**
 * A map keyed by run text, with no prototype: a loop, a tool call or an event type named `__proto__` or `constructor`
 * is its own key, never Object.prototype's (review R1-5).
 */
const dict = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

export function emptyRun(): RunModel {
  return {
    cards: [],
    pending: [],
    loops: dict(),
    openLoops: [],
    groups: [],
    lastSeq: 0,
    unreadable: 0,
    other: dict(),
  };
}

type Fields = Record<string, unknown>;

const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;
const obj = (value: unknown): Fields | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Fields) : undefined;
/** The parts of a prompt, or undefined when the list or any entry doesn't fit, so one bad entry drops them all. */
function partsOf(value: unknown): CardPrompt['parts'] {
  if (!Array.isArray(value)) return undefined;
  const parts: NonNullable<CardPrompt['parts']> = [];
  for (const item of value) {
    const part = obj(item);
    const kind = str(part?.kind);
    const name = str(part?.name);
    const bytes = num(part?.bytes);
    const untrusted = num(part?.untrusted);
    if (kind === undefined || name === undefined || bytes === undefined || untrusted === undefined) return undefined;
    parts.push({ kind, name, bytes, untrusted });
  }
  return parts;
}

const strings = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : undefined;

/**
 * The engine's own bookkeeping, which a card has nothing to show for: handled by being passed over, so that `other`
 * holds only what the page doesn't know.
 */
const PASSED_OVER = new Set([
  'run:adopted',
  'run:resumed',
  'journal:append',
  'run:keep_awake',
  'backup:skipped',
  'workflow:route',
  'workspace:leased',
  'workspace:lease_released',
  'workspace:created',
  'workspace:released',
  'ticket:claimed',
  'ticket:commented',
]);

const STAGE_KINDS = new Set(['agent', 'script', 'stage']);
const INTAKE_KINDS = new Set(['agent', 'script', 'stage', 'builtin']);

/** The command a tool call asked for: `input.command` when it is text, else the input as JSON, cut to 200 characters. */
function commandOf(input: unknown): string | undefined {
  if (input === undefined) return undefined;
  const command = str(obj(input)?.command);
  if (command !== undefined) return command;
  const shown = text(input);
  return shown.length > 200 ? `${shown.slice(0, 200)}…` : shown;
}

function newCard(
  model: RunModel,
  fields: { key: string; stage: string; call: number; kind: CardKind; startedAt: string },
) {
  const open = model.openLoops.at(-1);
  const loop = open === undefined ? undefined : model.loops[open];
  const card: StageCard = {
    ...fields,
    state: 'running',
    tries: 1,
    toolCalls: 0,
    denials: [],
    files: [],
    consumed: [],
    inputs: [],
    steps: [],
    timeline: [],
    turnUsage: [],
    usageTotals: [],
    events: 0,
    other: dict(),
    sessions: {
      costEnded: 0,
      costLive: 0,
      tokensEnded: noTokens(),
      tokensLive: noTokens(),
      turnsEnded: 0,
      turnLive: 0,
      toolsEnded: 0,
      toolsLive: 0,
      seen: false,
      session: 0,
    },
  };
  if (open !== undefined && loop !== undefined)
    card.iteration = { loop: open, iteration: loop.iteration, max: loop.max };
  model.cards.push(card);
  return card;
}

/** Keeps the update as its turn's record: a repeated turn of a session replaces the numbers and its end, a new one is added. */
function recordTurn(card: StageCard, turn: unknown, tokens: Fields | undefined, spent: number): void {
  const session = card.sessions.session;
  const last = card.turnUsage.at(-1);
  const before = last?.session === session ? last : undefined;
  const fields = {
    turn: num(turn) ?? last?.turn ?? 1,
    input: num(tokens?.input) ?? before?.input ?? 0,
    cacheRead: num(tokens?.cacheRead) ?? before?.cacheRead ?? 0,
    cacheWrite: num(tokens?.cacheWrite) ?? before?.cacheWrite ?? 0,
    output: num(tokens?.output) ?? before?.output ?? 0,
    costUsdSoFar: spent,
    at: card.timeline.length,
  };
  if (before !== undefined && before.turn === fields.turn) Object.assign(before, fields);
  else card.turnUsage.push({ session, ...fields });
}

/** Keeps the update as its session's provider total, a later one in the same session replacing it. */
function recordTotal(card: StageCard, turn: unknown, tokens: Fields | undefined, spent: number): void {
  const session = card.sessions.session;
  const record: TurnUsage = {
    session,
    turn: num(turn) ?? 1,
    input: num(tokens?.input) ?? 0,
    cacheRead: num(tokens?.cacheRead) ?? 0,
    cacheWrite: num(tokens?.cacheWrite) ?? 0,
    output: num(tokens?.output) ?? 0,
    costUsdSoFar: spent,
    at: card.timeline.length,
  };
  const at = card.usageTotals.findIndex((total) => total.session === session);
  if (at >= 0) card.usageTotals[at] = record;
  else card.usageTotals.push(record);
}

/** Adds the input to the card unless it holds the same binding from the same place. */
function addConsumed(card: StageCard, binding: string, from: string): void {
  if (!card.consumed.some((input) => input.binding === binding && input.from === from)) {
    card.consumed.push({ binding, from });
  }
}

/** Reads a start's `consumed` map: each binding with a string origin, `null` (an optional binding left unbound) left out. */
function readConsumed(card: StageCard, consumed: unknown): void {
  for (const [binding, from] of Object.entries(obj(consumed) ?? {})) {
    if (typeof from === 'string') addConsumed(card, binding, from);
  }
}

/** Brings the card's cost, turns and tool calls up to date with its sessions. */
function meter(card: StageCard): void {
  const { sessions } = card;
  card.toolCalls = sessions.toolsEnded + sessions.toolsLive;
  if (!sessions.seen) return;
  card.costUsd = sessions.costEnded + sessions.costLive;
  const { tokensEnded: ended, tokensLive: live } = sessions;
  card.tokens = {
    input: ended.input + live.input,
    output: ended.output + live.output,
    cacheRead: ended.cacheRead + live.cacheRead,
  };
  card.turns = sessions.turnsEnded + sessions.turnLive;
}

/** Ends the card's live session, with what its end says it spent where it says. */
function endSession(card: StageCard, end?: Fields): void {
  const { sessions } = card;
  const usage = obj(end?.usage);
  sessions.costEnded += num(usage?.costUsd) ?? sessions.costLive;
  const { tokensEnded: ended, tokensLive: live } = sessions;
  ended.input += num(usage?.inputTokens) ?? live.input;
  ended.output += num(usage?.outputTokens) ?? live.output;
  ended.cacheRead += num(usage?.cacheReadTokens) ?? live.cacheRead;
  sessions.tokensLive = noTokens();
  sessions.turnsEnded += num(end?.turns) ?? sessions.turnLive;
  sessions.toolsEnded += num(end?.toolCalls) ?? sessions.toolsLive;
  sessions.costLive = 0;
  sessions.turnLive = 0;
  sessions.toolsLive = 0;
}

function upsertFile(card: StageCard, name: string, fields: Omit<CardFile, 'name'>): void {
  const file = card.files.find((entry) => entry.name === name);
  if (file === undefined) card.files.push({ name, ...fields });
  else Object.assign(file, fields);
}

/** The roster stages with no card, in the roster's order. */
function pendingOf(model: RunModel): PendingCard[] {
  const called = new Set(model.cards.filter((card) => card.key !== model.intakeKey).map((card) => card.stage));
  return Object.entries(model.roster?.stages ?? {})
    .filter(([stage]) => !called.has(stage))
    .map(([stage, entry]) => {
      const given = str(entry.kind);
      const kind = given !== undefined && STAGE_KINDS.has(given) ? (given as PendingCard['kind']) : 'stage';
      const stageModel = str(entry.model);
      const stageHarness = str(entry.harness);
      const stageEffort = str(entry.effort);
      return {
        stage,
        kind,
        ...(stageEffort === undefined ? {} : { effort: stageEffort }),
        ...(stageModel === undefined ? {} : { model: stageModel }),
        ...(stageHarness === undefined ? {} : { harness: stageHarness }),
      };
    });
}

/** The card's tool call with `callId`, the latest when a resumed session reused it. */
const toolOf = (card: StageCard, callId: string): TimelineTool | undefined =>
  card.timeline.findLast((entry): entry is TimelineTool => entry.kind === 'tool' && entry.callId === callId);

const TOOL_ENDS = new Set(['completed', 'failed', 'denied']);

const count = (counts: Record<string, number>, type: string) => {
  counts[type] = (counts[type] ?? 0) + 1;
};

/** Folds one event into `model`. Never throws: an event that doesn't fit is counted as unreadable. */
export function applyEvent(model: RunModel, event: unknown): void {
  const e = obj(event);
  const type = str(e?.type);
  if (e === undefined || type === undefined) {
    model.unreadable++;
    return;
  }
  const seq = num(e.seq);
  if (seq !== undefined && seq > model.lastSeq) model.lastSeq = seq;
  const ts = str(e.ts) ?? '';
  const key = str(e.key);
  const card = key === undefined ? undefined : model.cards.find((entry) => entry.key === key.split('/')[0]);
  if (card !== undefined) card.events++;
  // A run:end with more of the run after it, other than a consumer's report, was a stop the run was resumed from, as
  // the follow reads it (src/events/follow.ts): the run is live again (review R1-2).
  if (model.end !== undefined && type !== 'run:end' && type !== 'error:consumer') {
    delete model.end;
    delete model.endedAt;
  }
  if (!fold(model, e, type, ts, key, card)) model.unreadable++;
  else if (type === 'run:start' || type === 'stage:start') model.pending = pendingOf(model);
}

/** Folds the event, and says whether its fields fit. */
function fold(model: RunModel, e: Fields, type: string, ts: string, key?: string, card?: StageCard): boolean {
  switch (type) {
    case 'run:start': {
      const workflow = obj(e.workflow);
      const roster = obj(e.roster);
      const stages = obj(roster?.stages);
      // Every roster entry is read as an object, so a run:start whose entries aren't is unreadable (review R1-4).
      if (roster === undefined || stages === undefined || obj(roster.intake) === undefined) return false;
      if (!Object.values(stages).every((entry) => obj(entry) !== undefined)) return false;
      const runId = str(e.runId);
      const name = str(workflow?.name);
      const version = num(workflow?.version);
      const source = obj(e.source);
      const budget = obj(e.budget);
      if (runId !== undefined) model.runId = runId;
      if (name !== undefined && version !== undefined) model.workflow = `${name}@${version}`;
      if (source !== undefined) model.source = source as RunModel['source'] & object;
      const fromRun = str(e.fromRun);
      if (fromRun !== undefined) model.fromRun = fromRun;
      if (budget !== undefined) {
        // Only the limits the view shows, each a finite number (review R2-4).
        const maxUsd = num(budget.maxUsd);
        const maxMinutes = num(budget.maxMinutes);
        model.budget = {
          ...(maxUsd === undefined ? {} : { maxUsd }),
          ...(maxMinutes === undefined ? {} : { maxMinutes }),
        };
      }
      model.startedAt = ts;
      model.roster = roster as unknown as Roster;
      return true;
    }
    case 'run:end': {
      const status = str(e.status);
      if (status === undefined) return false;
      model.end = { status };
      model.endedAt = ts;
      const stopReason = str(e.stopReason);
      const message = str(e.message);
      if (stopReason !== undefined) model.end.stopReason = stopReason;
      if (message !== undefined) model.end.message = message;
      return true;
    }
    case 'intake:start': {
      const kind = str(e.kind);
      const intake = str(e.intake);
      if (key === undefined || intake === undefined || kind === undefined || !INTAKE_KINDS.has(kind)) return false;
      if (card !== undefined) return false;
      const intakeCard = newCard(model, { key, stage: intake, call: 1, kind: kind as CardKind, startedAt: ts });
      const intakeHarness = str(e.harness);
      if (intakeHarness !== undefined) intakeCard.harness = intakeHarness;
      readConsumed(intakeCard, e.consumed);
      model.intakeKey = key;
      return true;
    }
    case 'stage:start': {
      const stage = str(e.stage);
      const call = num(e.call);
      const tryNumber = num(e.try);
      const kind = str(e.kind);
      if (key === undefined || stage === undefined || call === undefined || tryNumber === undefined) return false;
      if (kind === undefined || !STAGE_KINDS.has(kind) || key.includes('/')) return false;
      const started = card ?? newCard(model, { key, stage, call, kind: kind as CardKind, startedAt: ts });
      const group = model.groups.findIndex((each) => !each.ended && each.keys.includes(key));
      if (group !== -1) started.group ??= group;
      started.state = 'running';
      delete started.endedAt;
      if (tryNumber > started.tries) started.timeline.push({ kind: 'try', ts, try: tryNumber });
      started.tries = Math.max(started.tries, tryNumber);
      const stageModel = str(e.model) ?? model.roster?.stages[stage]?.model;
      if (stageModel !== undefined) started.model = stageModel;
      const onBackup = e.backup === true;
      const stageHarness = str(e.harness) ?? (onBackup ? undefined : str(model.roster?.stages[stage]?.harness));
      if (stageHarness !== undefined) started.harness = stageHarness;
      else if (onBackup) delete started.harness;
      readConsumed(started, e.consumed);
      if (onBackup) started.backup = true;
      else delete started.backup;
      const stageEffort = str(e.effort) ?? str(model.roster?.stages[stage]?.effort);
      if (stageEffort !== undefined) started.effort = stageEffort;
      return true;
    }
    case 'intake:end':
    case 'stage:end': {
      const outcome = str(e.outcome);
      if (card === undefined || outcome === undefined || key?.includes('/')) return false;
      card.state = 'settled';
      card.endedAt = ts;
      card.outcome = outcome;
      const resultPath = str(e.resultPath);
      if (resultPath !== undefined) card.resultPath = resultPath;
      const durationMs = num(e.durationMs) ?? Date.parse(ts) - Date.parse(card.startedAt);
      if (Number.isFinite(durationMs)) card.durationMs = durationMs;
      const errors = Array.isArray(e.errors) ? e.errors.map(obj) : undefined;
      if (errors !== undefined) {
        card.errors = errors.map((error) => ({ reason: str(error?.reason) ?? '', message: str(error?.message) ?? '' }));
      }
      return true;
    }
    case 'step:start': {
      const step = str(e.step);
      const index = num(e.index);
      const of = num(e.of);
      if (card === undefined || step === undefined || index === undefined || of === undefined) return false;
      const existing = card.steps.find((entry) => entry.step === step);
      const stepHarness = str(e.harness);
      const fields = {
        step,
        index,
        of,
        kind: str(e.kind) ?? '',
        ...(stepHarness === undefined ? {} : { harness: stepHarness }),
        ...(e.backup === true ? { backup: true as const } : {}),
      };
      if (existing === undefined) card.steps.push(fields);
      else {
        delete existing.backup;
        Object.assign(existing, fields);
      }
      card.timeline.push({ kind: 'step', ts, step, index, of });
      return true;
    }
    case 'step:end': {
      const step = card?.steps.find((entry) => entry.step === str(e.step));
      const outcome = str(e.outcome);
      if (step === undefined || outcome === undefined) return false;
      step.outcome = outcome;
      return true;
    }
    case 'loop:iteration': {
      const loop = str(e.loop);
      const iteration = num(e.iteration);
      const max = num(e.max);
      if (loop === undefined || iteration === undefined || max === undefined) return false;
      model.loops[loop] = { iteration, max };
      if (!model.openLoops.includes(loop)) model.openLoops.push(loop);
      return true;
    }
    case 'loop:exit': {
      const loop = str(e.loop);
      const iterations = num(e.iterations);
      const max = num(e.max);
      const reason = str(e.reason);
      if (loop === undefined || iterations === undefined || max === undefined) return false;
      if (reason !== 'break' && reason !== 'exceeded') return false;
      model.loops[loop] = { iteration: iterations, max, exited: reason };
      model.openLoops = model.openLoops.filter((name) => name !== loop);
      return true;
    }
    case 'all:start':
    case 'all:end': {
      const keys = strings(e.keys);
      if (keys === undefined || keys.length === 0) return false;
      const same = (each: { keys: string[] }) =>
        each.keys.length === keys.length && each.keys.every((entry, i) => entry === keys[i]);
      const known = model.groups.find(same);
      if (type === 'all:end') {
        if (known === undefined) return false;
        known.ended = true;
        known.endedAt = ts;
      } else if (known === undefined) model.groups.push({ keys, ended: false, startedAt: ts });
      return true;
    }
    case 'input:materialised': {
      const binding = str(e.binding);
      const from = str(e.from);
      if (binding === undefined || from === undefined) return false;
      if (card === undefined) return true;
      addConsumed(card, binding, from);
      if (key?.includes('/')) return true;
      const known = card.inputs.find((input) => input.binding === binding);
      if (known === undefined) card.inputs.push({ binding, from });
      else known.from = from;
      return true;
    }
    case 'prompt:rendered': {
      const path = str(e.path);
      const untrusted = num(e.untrusted);
      const conventions = strings(e.conventions);
      if (path === undefined || untrusted === undefined || conventions === undefined) return false;
      if (card === undefined || key?.includes('/')) return true;
      const bytes = num(e.bytes);
      const source = str(e.source);
      const parts = partsOf(e.parts);
      card.prompt = {
        path,
        untrusted,
        conventions,
        ...(obj(e.system) === undefined ? {} : { system: true as const }),
        ...(bytes === undefined ? {} : { bytes }),
        ...(parts === undefined ? {} : { parts }),
        ...(source === undefined ? {} : { source }),
      };
      return true;
    }
    case 'output:validated':
    case 'output:invalid': {
      if (type === 'output:invalid' && str(e.message) === undefined) return false;
      if (card === undefined || key?.includes('/')) return true;
      card.validation =
        type === 'output:validated' ? { ok: true, messages: [] } : { ok: false, messages: [str(e.message) ?? ''] };
      return true;
    }
    case 'harness:session_start': {
      if (card === undefined) return false;
      const id = str(e.sessionId);
      const adapter = str(e.adapter);
      if (id !== undefined && adapter !== undefined && !key?.includes('/')) card.session = { id, adapter };
      if (card.sessions.seen) {
        endSession(card);
        card.sessions.session++;
      }
      card.sessions.seen = true;
      meter(card);
      return true;
    }
    case 'harness:session_end': {
      if (card === undefined) return false;
      card.sessions.seen = true;
      endSession(card, e);
      meter(card);
      return true;
    }
    case 'usage:update': {
      const spent = num(e.costUsdSoFar);
      if (card === undefined || spent === undefined) return false;
      card.sessions.seen = true;
      card.sessions.costLive = spent;
      card.sessions.turnLive = num(e.turn) ?? card.sessions.turnLive;
      const tokens = obj(e.tokens);
      if (tokens !== undefined) {
        const live = card.sessions.tokensLive;
        live.input = num(tokens.input) ?? live.input;
        live.output = num(tokens.output) ?? live.output;
        live.cacheRead = num(tokens.cacheRead) ?? live.cacheRead;
      }
      if (e.providerTotal === true) recordTotal(card, e.turn, tokens, spent);
      else recordTurn(card, e.turn, tokens, spent);
      meter(card);
      return true;
    }
    case 'tool:start': {
      const callId = str(e.callId);
      if (card === undefined || callId === undefined) return false;
      card.timeline.push({ kind: 'tool', ts, callId, tool: str(e.tool) ?? '?', input: e.input, status: 'running' });
      card.sessions.toolsLive++;
      meter(card);
      return true;
    }
    case 'tool:end': {
      const callId = str(e.callId);
      const status = str(e.status);
      if (card === undefined || callId === undefined || status === undefined || !TOOL_ENDS.has(status)) return false;
      const tool = toolOf(card, callId);
      if (tool === undefined) return true;
      tool.status = status as TimelineTool['status'];
      const durationMs = num(e.durationMs);
      const result = str(e.result);
      if (durationMs !== undefined) tool.durationMs = durationMs;
      if (result !== undefined) tool.result = result;
      return true;
    }
    case 'agent:thinking': {
      const text = str(e.text);
      if (card === undefined || text === undefined) return false;
      // A model whose thinking is not summarized sends blocks with no text: there is nothing of them to show.
      if (text !== '') card.timeline.push({ kind: 'thinking', ts, text });
      return true;
    }
    case 'step:queued': {
      const exclusive = str(e.exclusive);
      const holder = str(obj(e.holder)?.runId);
      if (card === undefined || exclusive === undefined || holder === undefined) return false;
      card.timeline.push({ kind: 'queued', ts, exclusive, holder });
      return true;
    }
    case 'script:exec': {
      const command = str(e.command);
      if (card === undefined || command === undefined) return false;
      card.timeline.push({ kind: 'script', ts, command, ...(key?.includes('/') ? { step: key.split('/')[1] } : {}) });
      return true;
    }
    case 'script:exit': {
      if (card === undefined) return false;
      const durationMs = num(e.durationMs);
      if (durationMs === undefined) return false;
      const script = card.timeline.findLast(
        (entry): entry is TimelineScript => entry.kind === 'script' && entry.durationMs === undefined,
      );
      if (script === undefined) return true;
      script.durationMs = durationMs;
      const code = num(e.code);
      const signal = str(e.signal);
      const outcome = str(e.outcome);
      if (code !== undefined) script.code = code;
      if (signal !== undefined) script.signal = signal;
      if (outcome !== undefined) script.outcome = outcome;
      return true;
    }
    case 'permission:denied': {
      const callId = str(e.callId);
      const tool = str(e.tool);
      const rule = str(e.rule);
      if (card === undefined || callId === undefined || tool === undefined || rule === undefined) return false;
      const denial: Denial = {
        seq: num(e.seq) ?? 0,
        ts,
        callId,
        tool,
        rule,
        permissions: obj(e.permissions) ?? {},
        reason: str(e.reason) ?? '',
      };
      const asked = toolOf(card, callId);
      const command = commandOf(asked?.input);
      if (command !== undefined) denial.command = command;
      card.denials.push(denial);
      if (asked !== undefined) asked.denial = { rule, reason: denial.reason };
      return true;
    }
    case 'file:produced': {
      const name = str(e.name);
      if (card === undefined || name === undefined) return false;
      const fields: Omit<CardFile, 'name'> = {};
      const path = str(e.path);
      const bytes = num(e.bytes);
      const sha256 = str(e.sha256);
      if (path !== undefined) fields.path = path;
      if (bytes !== undefined) fields.bytes = bytes;
      if (sha256 !== undefined) fields.sha256 = sha256;
      upsertFile(card, name, fields);
      return true;
    }
    case 'file:validated': {
      const name = str(e.name);
      const ok = e.ok;
      if (card === undefined || name === undefined || typeof ok !== 'boolean') return false;
      upsertFile(card, name, { ok, checks: strings(e.checks) ?? [] });
      return true;
    }
    case 'agent:message': {
      const text = str(e.text);
      if (card === undefined || text === undefined) return false;
      card.message = text;
      card.timeline.push({ kind: 'message', ts, text });
      return true;
    }
    case 'ticket:fetched': {
      if (key === undefined || key !== model.intakeKey || model.ticket !== undefined) break;
      const ticketKey = str(e.ticketKey);
      const title = str(e.title);
      if (ticketKey === undefined || title === undefined) return false;
      model.ticket = { ticketKey, title, url: str(e.url) ?? '' };
      return true;
    }
    case 'codehost:pr_opened': {
      const number = num(e.number);
      const url = str(e.url);
      if (number === undefined || url === undefined) return false;
      model.pr = { number, url };
      return true;
    }
  }
  if (!PASSED_OVER.has(type)) count(card?.other ?? model.other, type);
  return true;
}

/** The model of `events`, folded in order. */
export function foldRun(events: readonly unknown[]): RunModel {
  const model = emptyRun();
  for (const event of events) applyEvent(model, event);
  return model;
}

/** The card's duration: its `durationMs` once settled, or the time since it started while it runs. */
export function elapsedMs(card: StageCard, now: number): number | undefined {
  if (card.durationMs !== undefined) return card.durationMs;
  const started = Date.parse(card.startedAt);
  return Number.isNaN(started) ? undefined : Math.max(0, now - started);
}
