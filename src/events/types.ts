// The event union: every line of a run's event stream, typed. It mirrors `sail.event.v1`, and
// test/events/types.test.ts keeps the two in step. Each event is the envelope `{ seq, ts, type, runId }` with its
// payload beside it. Every type has a closed payload here, and a call-level event carries the key of the call it belongs
// to. So do the provider families the port adapters emit: ticket:*, codehost:*, jev:* and workspace:*, and the families
// a harness emits, which the agent kind stamps with its call's key. A group's all:start and all:end carry its keys and
// no key of their own: a group is not a call. The schema still leaves some families open for the adapters to come
// (ADR-0012), but nothing emits them other than as typed here. Types only, apart from `EVENT_TYPES` and
// `QUEUE_EVENT_TYPES`, so importing this module does nothing.
import type { PromptPart } from '../engine/agent-prompt';
import type { ContractError } from '../engine/contract';
import type { JournalEntry } from '../engine/journal';
import type { IntakeEntry, RosterEntry } from '../engine/roster';
import type { StopReason } from '../engine/run-dir';
import type { RunHeader } from '../engine/run-header';
import type { PortErrorCode } from '../ports/errors';
import type { CheckStatus, MergeMethod, TicketMove, TicketRelation, TicketState, Usage } from '../ports/types';
import type { Budget, Effort, Permissions, SystemMode } from '../sdk/steps';

/** Every type a run's event stream carries, in `sail.event.v1`'s order. A queue's follow in the schema's enum. */
export const EVENT_TYPES = [
  'run:start',
  'run:end',
  'run:suspended',
  'run:keep_awake',
  'intake:start',
  'intake:end',
  'stage:start',
  'stage:end',
  'step:start',
  'step:end',
  'step:queued',
  'step:stalled',
  'backup:skipped',
  'loop:iteration',
  'loop:exit',
  'all:start',
  'all:end',
  'workflow:route',
  'journal:append',
  'agent:message',
  'agent:thinking',
  'harness:session_start',
  'harness:session_end',
  'tool:start',
  'tool:end',
  'permission:denied',
  'git:identity_changed',
  'script:exec',
  'script:exit',
  'input:materialised',
  'prompt:rendered',
  'memory:proposal',
  'output:validated',
  'output:invalid',
  'file:produced',
  'file:validated',
  'usage:update',
  'budget:warning',
  'budget:exceeded',
  'budget:raised',
  'ticket:fetched',
  'ticket:claimed',
  'ticket:updated',
  'ticket:commented',
  'ticket:created',
  'ticket:attached',
  'ticket:downloaded',
  'ticket:labelled',
  'ticket:unlabelled',
  'ticket:related',
  'ticket:edited',
  'codehost:pushed',
  'codehost:pr_opened',
  'codehost:checks',
  'codehost:checks_rerun',
  'codehost:labelled',
  'codehost:commented',
  'codehost:pr_updated',
  'codehost:merged',
  'jev:asked',
  'workspace:leased',
  'workspace:lease_released',
  'workspace:created',
  'workspace:released',
  'error:harness',
  'error:timeout',
  'error:crash',
  'error:consumer',
  'error:port',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

/** What the bus stamps on every event. */
export interface Envelope {
  /** 1, 2, 3… in the run's events file, without a gap. */
  seq: number;
  /** ISO 8601, UTC. */
  ts: string;
  runId: string;
}

type Outcome = JournalEntry['outcome'];

/** Binding → where it came from, as `result.json`'s `consumed` records it. */
type Consumed = Record<string, string | null>;

/** The payload of each type. A call-level type requires `key`, `<stage>#<call>[/<step>]`. */
interface Payloads {
  'run:start': {
    source: RunHeader['source'];
    workflow: RunHeader['workflow'];
    roster: { intake: IntakeEntry; stages: Record<string, RosterEntry> };
    adapters: RunHeader['adapters'];
    budget?: RunHeader['budget'];
    /** The run a seeded run reused calls from. */
    fromRun?: string;
  };
  'run:end': {
    status: 'completed' | 'failed' | 'suspended';
    /** Exactly when the run failed or was suspended. */
    stopReason?: StopReason;
    message?: string;
    /** Set when the workflow handed the run to a person with `run.handOver()`; the status is then `failed`. */
    handOver?: { reason: string; nextStep?: string };
    /** What the workflow returned, when it completed. */
    result?: unknown;
    /** The replays this process ran. */
    replays: number;
  };
  /**
   * A run suspended right before its `run:end`: on its budget (which budget, its limit and what was used), or on the
   * provider's usage limit (the call that hit it, and when it resets if the provider said), or on a provider that was
   * unavailable (the call whose step it ended).
   */
  'run:suspended':
    | { stopReason: 'budget_exceeded'; budget: 'usd' | 'minutes'; limit: number; used: number }
    | {
        stopReason: 'usage_limit';
        key: string;
        resetsAt?: string;
        harnessKey?: string;
        harnessKeys?: string[];
        model?: string;
      }
    | { stopReason: 'port_unavailable'; key: string };
  /** Whether the process driving the run holds a keep-awake: once per process, with no key. */
  'run:keep_awake': { held: true; by: string } | { held: false; reason: string };
  'stage:start': {
    key: string;
    stage: string;
    call: number;
    try: number;
    kind: 'agent' | 'script' | 'stage';
    consumed: Consumed;
    model?: string;
    /** The named harness the call ran on. Left out for the default harness. */
    harness?: string;
    /** The try runs on a backup of the step's model alias, after a try on an earlier target hit the usage limit. */
    backup?: true;
    /** The reasoning effort the call's agent step runs at. Left out when it sets none. */
    effort?: Effort;
    permissions?: Permissions;
    budget?: Budget;
    steps?: string[];
  };
  'stage:end': {
    key: string;
    stage: string;
    call: number;
    try: number;
    outcome: Outcome;
    durationMs: number;
    /** Relative to the run directory. */
    resultPath: string;
    /** Exactly when the outcome is `error`. */
    errors?: ContractError[];
  };
  'intake:start': {
    key: string;
    intake: string;
    kind: 'agent' | 'script' | 'stage' | 'builtin';
    steps?: string[];
    origin: string;
    consumed: Consumed;
    /** The named harness an agent intake ran on. Left out for the default harness. */
    harness?: string;
  };
  'intake:end': { key: string; outcome: Outcome; resultPath: string };
  'step:start': {
    key: string;
    stage: string;
    step: string;
    index: number;
    of: number;
    kind: 'agent' | 'script';
    /** The step's try: 1, unless an interruption or a correction gave it a later one. */
    try: number;
    model?: string;
    /** The named harness the step ran on. Left out for the default harness. */
    harness?: string;
    /** The try runs on a backup of the step's model alias, after a try on an earlier target hit the usage limit. */
    backup?: true;
    /** The reasoning effort the step runs at. Left out when it sets none. */
    effort?: Effort;
    command?: string;
  };
  'step:end': {
    key: string;
    step: string;
    try: number;
    outcome: Outcome;
    /** The step's result's `durationMs`, which its call's sums; absent only from events written before it existed. */
    durationMs?: number;
    /** Relative to the run directory. */
    resultPath: string;
    /** Exactly when the outcome is `error`. */
    errors?: ContractError[];
  };
  'step:stalled': { key: string; idleMs: number; since: string };
  /** A call that reached a backup of its model alias with no login or credential went on without it. */
  'backup:skipped': {
    key: string;
    model: string;
    /** The named harness the backup runs on. Left out for the default harness. */
    harness?: string;
    /** Why the backup can't run: the variable it needs, or the harness's own words. */
    reason: string;
  };
  'step:queued': {
    key: string;
    /** The exclusive slot the step waits for. */
    exclusive: string;
    /** The run and call that hold the slot now. */
    holder: { runId: string; key: string; pid: number; takenAt: string };
  };
  'input:materialised': { key: string; binding: string; from: string };
  'prompt:rendered': {
    key: string;
    try: number;
    /** `prompt.md`, relative to the run directory. */
    path: string;
    /** The untrusted values the prompt prints. */
    untrusted: number;
    fragments: { name: string; origin: string }[];
    /** The convention files appended, each relative to the workspace. */
    conventions: string[];
    /** The step's system file, relative to the workspace, and its mode. */
    system?: { path: string; mode: SystemMode };
    /** The step's memory: its name, its file relative to the workspace and the ids of the entries loaded. */
    memory?: { name: string; path: string; loaded: string[] };
    /** The size of `prompt.md` in UTF-8 bytes. */
    bytes?: number;
    /** The pieces of `prompt.md` in record order, each with its UTF-8 bytes and the untrusted values it prints. */
    parts?: PromptPart[];
    /** The stage's unrendered prompt file this try rendered, relative to the run directory, when it is inside it. */
    source?: string;
    /** The key of the call whose session this try resumes, sent the step's resume prompt. */
    resumes?: string;
  };
  /**
   * What a step's memory prompt came to. `proposed` names the entry's `id`; `dropped` its `reason`: `invalid` for an entry
   * that fails the memory entry schema. `none` is the normal answer, `failed` a rules file that could not be rendered
   * or a file that could not be written, and `skipped` is given by an older sail only.
   */
  'memory:proposal': {
    key: string;
    try: number;
    outcome: 'proposed' | 'none' | 'dropped' | 'failed' | 'skipped';
    id?: string;
    reason?: string;
  };
  'script:exec': {
    key: string;
    /** Relative to the workspace. */
    command: string;
    cwd: string;
    /** The preamble's names, in order, then `SAIL_EVENTS`. */
    envKeys: string[];
  };
  'script:exit': {
    key: string;
    code: number | null;
    signal?: string;
    /** What the exit code maps to, when it has a mapping. */
    outcome?: 'passed' | 'failed' | 'error';
    durationMs: number;
    stdoutBytes: number;
  };
  'output:validated': { key: string };
  'output:invalid': { key: string; message: string };
  'file:produced': { key: string; name: string; path: string; bytes: number; sha256: string };
  'file:validated': { key: string; name: string; ok: boolean; checks: string[] };
  'journal:append': {
    key: string;
    line: number;
    outcome: Outcome;
    /** Marks a reused call: the run it was taken from. */
    fromRun?: string;
    /** Present only on a reused intake's line: the run's ticket, its title untrusted text. */
    ticket?: { ticketKey: string; title: string; url: string };
  };
  'loop:iteration': {
    loop: string;
    iteration: number;
    max: number;
    /** Where the previous pass's feedback came from: a call's output pointer, or `workflow`. */
    feedback?: { from: string };
  };
  'loop:exit': { loop: string; iterations: number; max: number; reason: 'break' | 'exceeded' };
  /** A group starting: its keys in declaration order, and the ones this process starts now, all of them unless resumed. */
  'all:start': { keys: string[]; running: string[] };
  /** A group whose every call is journaled: each call's outcome, and how long the group took in this process. */
  'all:end': { keys: string[]; outcomes: Record<string, Outcome>; durationMs: number };
  /** The last journaled call's key and outcome, and what the workflow did next: a call's key, `end` or `fail`. */
  'workflow:route': { at: string; value: Outcome; took: string };
  // The harness families. A harness emits them without a key, and the agent kind stamps its call's.
  'harness:session_start': { key: string; adapter: string; sessionId: string; model: string };
  /** One per session, with what it spent in all. `sessionId` is left out only when the harness reported none. */
  'harness:session_end': {
    key: string;
    sessionId?: string;
    outcome: 'done' | 'blocked' | 'error';
    /** Why the session ended, in the harness's own word, such as `submitted`. */
    reason?: string;
    turns: number;
    toolCalls: number;
    denials: number;
    usage: Usage;
    /** Written by an older sail only, on its memory request's session end, whose figures add to its step's. */
    memoryPrompt?: true;
  };
  'agent:message': { key: string; text: string };
  'agent:thinking': { key: string; text: string };
  'tool:start': { key: string; callId: string; tool: string; input: unknown };
  'tool:end': {
    key: string;
    callId: string;
    status: 'completed' | 'denied' | 'failed';
    durationMs: number;
    /** The start of the text the tool returned, when it returned any. */
    result?: string;
  };
  'permission:denied': {
    key: string;
    callId: string;
    tool: string;
    /** The permission that denied the call. */
    rule: 'read' | 'write' | 'commands' | 'network' | 'tools';
    /** The step's permissions under `rule`. */
    permissions: Partial<Permissions>;
    reason: string;
  };
  /**
   * The clone's local `user.name` or `user.email` differs after an agent step's session. Nothing is put back, and the
   * step and the run go on: a person decides whether the change was theirs.
   */
  'git:identity_changed': {
    key: string;
    try: number;
    before: { name?: string; email?: string };
    after: { name?: string; email?: string };
  };
  /** Cumulative within its session: the last one before the session's end is what the session spent. */
  'usage:update': {
    key: string;
    turn: number;
    tokens: { input: number; cacheRead: number; cacheWrite: number; output: number };
    costUsdSoFar: number;
  };
  /** A step's budget carries its call's key, and the run's carries none. */
  'budget:warning': { key?: string; budget: 'turns' | 'usd' | 'minutes'; limit: number; used: number };
  'budget:exceeded': { key?: string; budget: 'turns' | 'usd' | 'minutes'; limit: number; used: number };
  /** A raise given to `sail resume`: what it added, at least one of the two, and the run's budget after it. */
  'budget:raised': { usd?: number; minutes?: number; budget: NonNullable<RunHeader['budget']> };
  'error:harness': { key: string; message: string };
  'error:timeout': { key: string; message: string; timeoutSeconds: number };
  'error:crash': { message: string; key?: string };
  'error:consumer': { consumer: string; failed: { seq: number; type: EventType }; message: string };
  /** A port call of a script step's `sail port` that failed, with the port's own message (DECISIONS D3). */
  'error:port': {
    key?: string;
    port: 'ticketSource' | 'codeHost' | 'jev';
    op: string;
    code: PortErrorCode;
    message: string;
  };
  // The provider families (D10). A ticket, codehost or jev event carries its call's key when a call emitted it, and none
  // at dispatch; a workspace event carries none.
  'ticket:fetched': {
    key?: string;
    ticketKey: string;
    /** The ticket's title, as the provider gave it: untrusted text. */
    title: string;
    url: string;
    comments: number;
    links: number;
    attachments: number;
    durationMs: number;
  };
  'ticket:claimed': { key?: string; ticketKey: string; state: TicketState };
  'ticket:updated': { key?: string; ticketKey: string; change: { state: TicketMove }; state: TicketState };
  'ticket:commented': { key?: string; ticketKey: string; body: string };
  /** A ticket `create` filed. Its title is the workflow's own text. */
  'ticket:created': { key?: string; ticketKey: string; title: string; url: string };
  /** A file `attach` attached: its name, content type and size in bytes, and the attachment's URL. */
  'ticket:attached': { key?: string; ticketKey: string; name: string; contentType: string; size: number; url: string };
  /** A file `download` fetched: its name as the ticket gives it, its content type when served with one, its size in bytes and URL. */
  'ticket:downloaded': {
    key?: string;
    ticketKey: string;
    name: string;
    contentType?: string;
    size: number;
    url: string;
  };
  /** A label `addLabel` added: the label and the ticket's labels afterwards. */
  'ticket:labelled': { key?: string; ticketKey: string; label: string; labels: string[] };
  /** A label `removeLabel` removed: the label and the ticket's labels afterwards. */
  'ticket:unlabelled': { key?: string; ticketKey: string; label: string; labels: string[] };
  /** A relation `relate` made: the ticket's kind of relation to another, and the ticket's state afterwards. */
  'ticket:related': {
    key?: string;
    ticketKey: string;
    kind: TicketRelation;
    to: string;
    state: TicketState;
  };
  /** A change `edit` made: the fields it set, `title` and `description`, at least one. */
  'ticket:edited': { key?: string; ticketKey: string; fields: ('title' | 'description')[] };
  'codehost:pushed': { key?: string; branch: string; headSha: string };
  'codehost:pr_opened': {
    key?: string;
    number: number;
    url: string;
    draft: boolean;
    base: string;
    head: string;
    ticketKey?: string;
  };
  'codehost:checks': { key?: string; number: number; headSha: string; checks: { name: string; status: CheckStatus }[] };
  /** The failed checks `rerunChecks` ran again on the head, by name: never empty. */
  'codehost:checks_rerun': { key?: string; number: number; headSha: string; checks: string[] };
  'codehost:labelled': { key?: string; number: number; label: string; change: 'added' | 'removed' };
  'codehost:commented': { key?: string; number: number; body: string };
  /** A pull request's title or body changed: the fields, never the new text. Never empty. */
  'codehost:pr_updated': { key?: string; number: number; changed: ('title' | 'body')[] };
  'codehost:merged': { key?: string; number: number; method: MergeMethod; sha: string };
  /** A Jev call that was answered: the model, how many questions it held, how long it took and what it used. */
  'jev:asked': {
    key?: string;
    model: string;
    questions: number;
    latencyMs: number;
    usage?: { inputTokens: number; outputTokens: number };
  };
  /** `took` is the stale run whose lease this one replaced. */
  'workspace:leased': { remote: string; branch: string; took?: string };
  'workspace:lease_released': { remote: string; branch: string };
  /**
   * `standing` is set only with the `standing` option on: `leased` for a standing workspace, `none_free` for a per-run
   * one. `skipped` names each standing workspace the start could not use, with why, when there was one.
   */
  'workspace:created': {
    path: string;
    branch: string;
    baseSha: string;
    startSha?: string;
    standing?: 'leased' | 'none_free';
    skipped?: string[];
    durationMs: number;
  };
  /**
   * `ref` is where the released workspace's commits are kept, at `head`, when its `HEAD` had moved past its base: a
   * workspace that was removed, or a standing one that was freed and left in place, which says `kept: true`.
   */
  'workspace:released': { path: string; kept: boolean; ref?: string; head?: string };
}

type PayloadOf<T extends EventType> = Payloads[T];

/** One line of a run's event stream. */
export type SailEvent = { [T in EventType]: Envelope & { type: T } & PayloadOf<T> }[EventType];

/** An event as it is emitted: the bus stamps the envelope. */
export type NewEvent = { [T in EventType]: { type: T } & PayloadOf<T> }[EventType];

/** An event as a step emits it: the call stamps its key. */
export type CallEvent = { [T in EventType]: { type: T } & Omit<PayloadOf<T>, 'key'> }[EventType];

export type Emit = (event: NewEvent) => void;

export type CallEmit = (event: CallEvent) => void;

type ProviderType = Extract<
  EventType,
  `ticket:${string}` | `codehost:${string}` | `jev:${string}` | `workspace:${string}`
>;

/** An event as an adapter emits it, without the key: its caller stamps one. */
export type ProviderEvent = Extract<CallEvent, { type: ProviderType }>;

export type ProviderEmit = (event: ProviderEvent) => void;

/** A failed port call, as `sail port` reports it into the port events file: its caller stamps the key. */
export type PortErrorEvent = Extract<CallEvent, { type: 'error:port' }>;

/** Receives the event stream and does one thing with it. A consumer that throws is reported as `error:consumer`. */
export interface Consumer {
  readonly name: string;
  onEvent(event: SailEvent): void;
}

/**
 * Every type a watched workflow's queue event stream carries, after `EVENT_TYPES` in `sail.event.v1`'s enum. Each has
 * a closed payload: the watch set's changes, the polls, queued items, dispatches, lease skips, drops, parking, errors,
 * and what the watcher did with a dispatched run it found: adopted it, or resumed it. Then a requeue by hand, the
 * dispatch's hold and release, a move by hand, and an item that waits on its ticket's prerequisites.
 */
export const QUEUE_EVENT_TYPES = [
  'watch:added',
  'watch:removed',
  'queue:polled',
  'queue:item_added',
  'queue:dispatched',
  'queue:skipped_leased',
  'queue:dropped',
  'queue:parked',
  'queue:error',
  'run:adopted',
  'run:resumed',
  'queue:requeued',
  'queue:held',
  'queue:released',
  'queue:moved',
  'queue:waiting',
] as const;
export type QueueEventType = (typeof QUEUE_EVENT_TYPES)[number];

/** What a queue event stream stamps on every event: the run's envelope without `runId`. */
export interface QueueEnvelope {
  /** 1, 2, 3… in the queue's events file, without a gap across restarts. */
  seq: number;
  /** ISO 8601, UTC. */
  ts: string;
}

/** The queue payloads, all closed. Each names the watched workflow it belongs to. */
export interface QueuePayloads {
  /** The watcher `pid` added the workflow to its watch set, polling `label` every `everyMs`. */
  'watch:added': { workflow: string; pid: number; label: string; everyMs: number; maxConcurrentRuns: number };
  /** The watcher `pid` took the workflow out of its watch set, or stopped. */
  'watch:removed': { workflow: string; pid: number };
  'queue:polled': {
    workflow: string;
    kind: 'ticket' | 'pr' | 'tick';
    label: string;
    found: number;
    added: number;
    durationMs: number;
  };
  /** The title is the provider's: untrusted text. */
  'queue:item_added': {
    workflow: string;
    dedupKey: string;
    source:
      | { kind: 'ticket'; ticketKey: string }
      | { kind: 'pr'; number: number; headSha: string; branch: string }
      | { kind: 'tick'; workflow: string; dueAt: string };
    title: string;
  };
  /**
   * Run `run` started for the item, as process `pid`: its `attempt`th dispatch. The field isn't `runId`: a queue event
   * belongs to its workflow, and its envelope has no run.
   */
  'queue:dispatched': { workflow: string; dedupKey: string; run: string; attempt: number; pid: number };
  /** A due item left queued because run `heldBy` holds its branch's lease: it used no slot and counted no attempt. */
  'queue:skipped_leased': { workflow: string; dedupKey: string; branch: string; heldBy: string };
  /** An item taken out of the queue: its re-check found it no longer designated or in a pick-up state. */
  'queue:dropped': { workflow: string; dedupKey: string; reason: string };
  'queue:parked': { workflow: string; dedupKey: string; attempts: number; reason: string };
  /** `retryInMs` is given exactly when the workflow isn't paused. */
  'queue:error': {
    workflow: string;
    port: 'ticketSource' | 'codeHost';
    adapter: string;
    code?: PortErrorCode;
    message: string;
    paused: boolean;
    retryInMs?: number;
  };
  /** The watcher took charge of run `run`, alive as process `pid`: one it dispatched, or one a resume started. */
  'run:adopted': { workflow: string; dedupKey: string; run: string; pid: number };
  /**
   * The watcher started `sail resume <run>` as process `pid`, for a run it found `running` with its process gone, or
   * `suspended` with `interrupted`, `usage_limit`, `port_unavailable` or `crashed`. `unwatched` is no longer given: it is
   * kept so a queue event stream an older watcher wrote still reads.
   */
  'run:resumed': { workflow: string; dedupKey: string; run: string; pid: number; from: ResumedFrom };
  /** A parked or failed item put back in the queue by hand, with no attempts. */
  'queue:requeued': { workflow: string; dedupKey: string; reason: string };
  /**
   * A workflow's dispatch held because run `run` hit the usage limit or several runs could not reach a provider, until a
   * time, or with no `until` because its definitions need a newer sail, until the running sail changes. With a
   * `dedupKey` it is that one item held, because its run could not reach a provider: the workflow dispatches on. The
   * queue is unchanged.
   */
  'queue:held': { workflow: string; dedupKey?: string; until?: string; run: string; reason: string };
  /** A workflow's held dispatch, or with a `dedupKey` one held item, released: its hold passed. */
  'queue:released': { workflow: string; dedupKey?: string };
  /** A queued item put directly `before` or `after` another queued item by hand: exactly one of the two is given. */
  'queue:moved': { workflow: string; dedupKey: string; before?: string; after?: string; reason: string };
  /** A queued item held at dispatch because its ticket's prerequisites are open: `on` names them. Emitted when `on` changes. */
  'queue:waiting': { workflow: string; dedupKey: string; on: string[] };
}

/** Where a resumed run was: running with its process gone, or suspended, with why. */
export type ResumedFrom =
  | { status: 'running' }
  | { status: 'suspended'; stopReason: 'interrupted' | 'unwatched' | 'usage_limit' | 'port_unavailable' | 'crashed' };

type QueuePayloadOf<T extends QueueEventType> = QueuePayloads[T];

/** One line of a queue's event stream. */
export type QueueEvent = {
  [T in QueueEventType]: QueueEnvelope & { type: T } & QueuePayloadOf<T>;
}[QueueEventType];

/** A queue event as it is emitted: the stream stamps the envelope. */
export type NewQueueEvent = { [T in QueueEventType]: { type: T } & QueuePayloadOf<T> }[QueueEventType];
