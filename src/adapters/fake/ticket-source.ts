// The fake TicketSource: tickets in a committed seed file, with every change kept in a separate state file that later
// instances read, so a claim made in one process is seen in the next (D1). A ticket's comments and moves can be
// scripted, so a test can have the provider refuse one.
import { z } from 'zod';
import type { ProviderEvent } from '../../events/types';
import { PortError } from '../../ports/errors';
import {
  checkAttachment,
  fetchInterrupted,
  MAX_ATTACHMENT_BYTES,
  overCap,
  type ProviderOptions,
  type TicketSource,
} from '../../ports/ticket-source';
import {
  Attachment,
  Comment,
  Link,
  type ListedTicket,
  type Ticket,
  TicketMove,
  TicketPriority,
  TicketRelation,
  TicketState,
  TicketStateType,
} from '../../ports/types';
import { createStore } from './store';

export interface FakeTicketSourceOptions extends ProviderOptions {
  /** The committed world. Never written. */
  readonly seed: string;
  /** Where the world's changes are kept. Read instead of `seed` once it exists. */
  readonly state: string;
  /** The state names a designated ticket is picked up from. Every unstarted state when left out. */
  readonly pickUp?: readonly string[];
  /** How long a change waits for another process's lock on the world, in ms. The store's default when left out. */
  readonly lockWaitMs?: number;
}

/** Every state the fake knows, with the type it reports it as. A `pickUp` entry is checked against it. */
export const FAKE_STATES: readonly TicketState[] = [
  { type: 'unstarted', name: 'Triage' },
  { type: 'unstarted', name: 'Backlog' },
  { type: 'unstarted', name: 'Todo' },
  { type: 'started', name: 'In Progress' },
  { type: 'started', name: 'In Review' },
  { type: 'completed', name: 'Done' },
  { type: 'canceled', name: 'Canceled' },
];

/** Throws naming the first `pickUp` entry that is no unstarted state of the fake. */
export function checkFakePickUp(pickUp: readonly string[]): void {
  for (const name of pickUp) {
    const known = FAKE_STATES.find((state) => state.name === name);
    if (known === undefined) {
      throw new Error(`option pickUp: '${name}' is no state of the fake ticket source`);
    }
    if (known.type !== 'unstarted') {
      throw new Error(`option pickUp: '${name}' is a ${known.type} state; pickUp takes unstarted states`);
    }
  }
}

const TicketAnswers = z.array(z.enum(['ok', 'unavailable'])).min(1);

/**
 * An attachment as the seed holds it: the port's, with the file behind it. `content` is UTF-8 text and `base64` bytes;
 * `size` is the size the file reports, so a seed can stand for an oversized file without holding it; `answer` of
 * `unavailable` is the provider refusing the download.
 */
const StoredAttachment = Attachment.extend({
  content: z.string().optional(),
  base64: z.string().optional(),
  size: z.number().int().nonnegative().optional(),
  answer: z.enum(['ok', 'unavailable']).optional(),
});
type StoredAttachment = z.infer<typeof StoredAttachment>;

/** A ticket as the seed holds it: its URL and `raw` are derived. */
const StoredTicket = z.object({
  ticketKey: z.string(),
  title: z.string(),
  description: z.string(),
  state: TicketState,
  priority: TicketPriority.optional(),
  labels: z.array(z.string()),
  comments: z.array(Comment),
  links: z.array(Link),
  attachments: z.array(StoredAttachment),
  /** The keys of the tickets that block this one. A key no ticket of the world has is an unreadable prerequisite. */
  prerequisites: z.array(z.string()).optional(),
  /** What each comment, update, add-label or remove-label call is answered, the last repeating: `unavailable` is the provider refusing it, a PortError. */
  answers: z
    .object({
      comment: TicketAnswers.optional(),
      update: TicketAnswers.optional(),
      addLabel: TicketAnswers.optional(),
      removeLabel: TicketAnswers.optional(),
    })
    .optional(),
  /** How many comment, update, add-label and remove-label calls the ticket has answered. Kept only for a ticket with `answers`. */
  reads: z
    .object({
      comment: z.number().int().default(0),
      update: z.number().int().default(0),
      addLabel: z.number().int().default(0),
      removeLabel: z.number().int().default(0),
    })
    .optional(),
});
type StoredTicket = z.infer<typeof StoredTicket>;

/** `labels` names the team's labels; a seed without it knows every label. */
const World = z.object({ labels: z.array(z.string()).optional(), tickets: z.array(StoredTicket) });
type World = z.infer<typeof World>;

/** The team's spelling of `name`, matched without regard to case. An unknown label is `invalid`. */
function knownLabel(world: World, op: string, name: string): string {
  if (world.labels === undefined) return name;
  const found = world.labels.find((each) => each.toLowerCase() === name.toLowerCase());
  if (found === undefined) throw new PortError('ticketSource', op, 'invalid', `no label ${name}`);
  return found;
}

/** The fake's state for each move, named as a Linear-like provider names them. */
const STATES: Record<TicketMove, TicketState> = {
  unstarted: { type: 'unstarted', name: 'Todo' },
  'in-progress': { type: 'started', name: 'In Progress' },
  'in-review': { type: 'started', name: 'In Review' },
  done: { type: 'completed', name: 'Done' },
  canceled: { type: 'canceled', name: 'Canceled' },
};

/** The state `relate` leaves a duplicate in. */
const DUPLICATE: TicketState = { type: 'canceled', name: 'Duplicate' };

/** What the other ticket's link calls a relation, read from its side. */
const INVERSE: Record<TicketRelation, string> = {
  related: 'related',
  blocks: 'blocked by',
  duplicate: 'duplicated by',
};

const KEY = /^FAKE-\d+$/;
const URL_KEY = /^fake:\/\/tickets\/(FAKE-\d+)$/;

const ticketNumber = (ticketKey: string): number => Number(ticketKey.slice('FAKE-'.length));

/** A copy of the stored ticket without its scripts, so changing what a caller is given never reaches the store. */
const bare = (
  stored: StoredTicket,
): Omit<StoredTicket, 'answers' | 'reads' | 'attachments'> & {
  attachments: Attachment[];
} => {
  const { answers: _answers, reads: _reads, attachments, ...rest } = structuredClone(stored);
  return { ...rest, attachments: attachments.map(portAttachment) };
};

/** The port's attachment: the stored one without the file behind it. */
const portAttachment = ({
  content: _c,
  base64: _b,
  size: _s,
  answer: _a,
  ...attachment
}: StoredAttachment): Attachment => attachment;

/** The fake's own uploads: where `attach` puts a file. */
const HOSTED = /^fake:\/\/tickets\/FAKE-\d+\/attachments\/\d+$/;

type ScriptedOp = 'comment' | 'update' | 'addLabel' | 'removeLabel';

/** Takes the answer the ticket's script gives its next `op` call, and counts the call. */
function answerFor(ticket: StoredTicket, op: ScriptedOp): 'ok' | 'unavailable' {
  const script = ticket.answers?.[op];
  if (script === undefined) return 'ok';
  const reads = ticket.reads ?? { comment: 0, update: 0, addLabel: 0, removeLabel: 0 };
  const answer = script[Math.min(reads[op], script.length - 1)] as 'ok' | 'unavailable';
  ticket.reads = { ...reads, [op]: reads[op] + 1 };
  return answer;
}

const refused = (op: ScriptedOp) => new PortError('ticketSource', op, 'unavailable', `fake: ${op} refused (scripted)`);

const toTicket = (stored: StoredTicket, world: World): Ticket => {
  const { prerequisites, ...rest } = bare(stored);
  return {
    ...rest,
    ...(prerequisites === undefined || prerequisites.length === 0
      ? {}
      : {
          prerequisites: prerequisites.map((ticketKey) => {
            const found = world.tickets.find((each) => each.ticketKey === ticketKey);
            return found === undefined ? { ticketKey } : { ticketKey, state: { ...found.state } };
          }),
        }),
    url: `fake://tickets/${stored.ticketKey}`,
    raw: bare(stored),
  };
};

const toListed = (stored: StoredTicket): ListedTicket => {
  const { ticketKey, title, description, state, labels } = bare(stored);
  return {
    ticketKey,
    title,
    description,
    state,
    labels,
    url: `fake://tickets/${ticketKey}`,
    raw: bare(stored),
  };
};

export function createFakeTicketSource(options: FakeTicketSourceOptions): TicketSource {
  const store = createStore({
    seed: options.seed,
    state: options.state,
    schema: World,
    port: 'ticketSource',
    ...(options.lockWaitMs === undefined ? {} : { lockWaitMs: options.lockWaitMs }),
  });
  const now = () => options.now?.() ?? new Date();
  const emit = (event: ProviderEvent) => options.emit?.(event);
  const { pickUp } = options;
  const canPickUp = (ticket: Pick<Ticket, 'state'>) =>
    ticket.state.type === 'unstarted' && (pickUp === undefined || pickUp.includes(ticket.state.name));
  const find = (world: World, op: string, ticketKey: string): StoredTicket => {
    const found = world.tickets.find((ticket) => ticket.ticketKey === ticketKey);
    if (found === undefined) throw new PortError('ticketSource', op, 'not_found', `no ticket ${ticketKey}`);
    return found;
  };

  const relabel = async (op: 'addLabel' | 'removeLabel', ticketKey: string, label: string) => {
    const adding = op === 'addLabel';
    const changed = store.change((world) => {
      const ticket = find(world, op, ticketKey);
      const name = knownLabel(world, op, label);
      if (answerFor(ticket, op) === 'unavailable') return undefined;
      const carried = ticket.labels.includes(name);
      if (carried === adding) return { name, changed: false, ticketKey, labels: [...ticket.labels], raw: bare(ticket) };
      ticket.labels = adding ? [...ticket.labels, name] : ticket.labels.filter((each) => each !== name);
      return { name, changed: true, ticketKey, labels: [...ticket.labels], raw: bare(ticket) };
    });
    if (changed === undefined) throw refused(op);
    const { name, changed: did, ...relabelled } = changed;
    if (did)
      emit({
        type: adding ? 'ticket:labelled' : 'ticket:unlabelled',
        ticketKey,
        label: name,
        labels: relabelled.labels,
      });
    return relabelled;
  };

  return {
    name: 'fake',
    parseKey: (ref) => (KEY.test(ref) ? ref : URL_KEY.exec(ref)?.[1]),
    async get(ticketKey, options) {
      if (options?.signal?.aborted) throw fetchInterrupted('get', ticketKey);
      const started = now().getTime();
      const world = store.read();
      const ticket = toTicket(find(world, 'get', ticketKey), world);
      emit({
        type: 'ticket:fetched',
        ticketKey,
        title: ticket.title,
        url: ticket.url,
        comments: ticket.comments.length,
        links: ticket.links.length,
        attachments: ticket.attachments.length,
        durationMs: Math.max(0, now().getTime() - started),
      });
      return ticket;
    },
    isDesignated: (ticket, label) => ticket.labels.includes(label),
    canPickUp,
    async listDesignated(label, options) {
      if (options?.signal?.aborted) throw fetchInterrupted('listDesignated', `the tickets labelled ${label}`);
      const world = store.read();
      return world.tickets
        .filter((ticket) => ticket.labels.includes(label) && canPickUp(ticket))
        .sort((a, b) => ticketNumber(a.ticketKey) - ticketNumber(b.ticketKey))
        .map((ticket) => toTicket(ticket, world));
    },
    async list(filter) {
      if (filter.state !== undefined && !TicketStateType.safeParse(filter.state).success) {
        throw new PortError('ticketSource', 'list', 'invalid', `${String(filter.state)} is not a ticket state`);
      }
      return store
        .read()
        .tickets.filter(
          (ticket) =>
            (filter.state === undefined || ticket.state.type === filter.state) &&
            (filter.label === undefined || ticket.labels.includes(filter.label)),
        )
        .sort((a, b) => ticketNumber(a.ticketKey) - ticketNumber(b.ticketKey))
        .map(toListed);
    },
    async claim(ticketKey) {
      const result = store.change((world) => {
        const ticket = find(world, 'claim', ticketKey);
        const claimed = canPickUp(ticket);
        if (claimed) ticket.state = { ...STATES['in-progress'] };
        return { claimed, state: { ...ticket.state }, raw: bare(ticket) };
      });
      if (result.claimed) emit({ type: 'ticket:claimed', ticketKey, state: result.state });
      return result;
    },
    async update(ticketKey, change) {
      // A move from outside TypeScript, such as `sail port`, is checked before it reaches the state file.
      if (!TicketMove.safeParse(change.state).success) {
        throw new PortError('ticketSource', 'update', 'invalid', `${String(change.state)} is not a move`);
      }
      const moved = store.change((world) => {
        const ticket = find(world, 'update', ticketKey);
        if (answerFor(ticket, 'update') === 'unavailable') return undefined;
        ticket.state =
          change.state === 'unstarted' && pickUp?.[0] !== undefined
            ? { type: 'unstarted', name: pickUp[0] }
            : { ...STATES[change.state] };
        return { state: { ...ticket.state }, raw: bare(ticket) };
      });
      if (moved === undefined) throw refused('update');
      emit({ type: 'ticket:updated', ticketKey, change: { state: change.state }, state: moved.state });
      return moved;
    },
    async comment(ticketKey, body) {
      const posted = store.change((world) => {
        const ticket = find(world, 'comment', ticketKey);
        if (answerFor(ticket, 'comment') === 'unavailable') return undefined;
        ticket.comments.push({ author: 'sail', body, createdAt: now().toISOString() });
        const id = `comment-${ticket.comments.length}`;
        return { id, url: `fake://tickets/${ticketKey}#${id}`, raw: bare(ticket) };
      });
      if (posted === undefined) throw refused('comment');
      emit({ type: 'ticket:commented', ticketKey, body });
      return posted;
    },
    async create({ title, description, labels }) {
      const created = store.change((world) => {
        const highest = Math.max(0, ...world.tickets.map((ticket) => ticketNumber(ticket.ticketKey)));
        const ticket: StoredTicket = {
          ticketKey: `FAKE-${highest + 1}`,
          title,
          description,
          state: { ...STATES.unstarted },
          labels: [...labels],
          comments: [],
          links: [],
          attachments: [],
        };
        world.tickets.push(ticket);
        return { ticketKey: ticket.ticketKey, url: `fake://tickets/${ticket.ticketKey}`, raw: bare(ticket) };
      });
      emit({ type: 'ticket:created', ticketKey: created.ticketKey, title, url: created.url });
      return created;
    },
    addLabel: (ticketKey, label) => relabel('addLabel', ticketKey, label),
    removeLabel: (ticketKey, label) => relabel('removeLabel', ticketKey, label),
    async relate(ticketKey, { kind, to }) {
      if (!TicketRelation.safeParse(kind).success) {
        throw new PortError('ticketSource', 'relate', 'invalid', `${String(kind)} is not a relation`);
      }
      if (to === ticketKey) {
        throw new PortError('ticketSource', 'relate', 'invalid', `${ticketKey} can't be related to itself`);
      }
      const related = store.change((world) => {
        const ticket = find(world, 'relate', ticketKey);
        const other = find(world, 'relate', to);
        const blocksOther = (other.prerequisites ?? []).includes(ticketKey);
        const blockedByOther = (ticket.prerequisites ?? []).includes(to);
        if (kind === 'blocks' && blockedByOther) {
          throw new PortError(
            'ticketSource',
            'relate',
            'invalid',
            `${to} already blocks ${ticketKey}: two tickets can't wait on each other`,
          );
        }
        if (kind === 'related' && (blocksOther || blockedByOther)) {
          // A pair has one relation, so a related would replace the block: the block stands and is the answer.
          const [prerequisite, blocked] = blocksOther ? [ticket, other] : [other, ticket];
          return {
            ticketKey: prerequisite.ticketKey,
            kind: 'blocks' as const,
            to: blocked.ticketKey,
            state: { ...prerequisite.state },
            raw: bare(prerequisite),
          };
        }
        if (kind === 'blocks') {
          const dropRelated = (from: typeof ticket, key: string) => {
            from.links = from.links.filter(
              (link) => !(link.url === `fake://tickets/${key}` && link.title?.startsWith('related ')),
            );
          };
          dropRelated(ticket, to);
          dropRelated(other, ticketKey);
        }
        ticket.links.push({ url: `fake://tickets/${to}`, title: `${kind} ${to}: ${other.title}` });
        other.links.push({
          url: `fake://tickets/${ticketKey}`,
          title: `${INVERSE[kind]} ${ticketKey}: ${ticket.title}`,
        });
        if (kind === 'blocks' && !blocksOther) {
          other.prerequisites = [...(other.prerequisites ?? []), ticketKey];
        }
        if (kind === 'duplicate') ticket.state = { ...DUPLICATE };
        return { ticketKey, kind, to, state: { ...ticket.state }, raw: bare(ticket) };
      });
      emit({
        type: 'ticket:related',
        ticketKey: related.ticketKey,
        kind: related.kind,
        to: related.to,
        state: related.state,
      });
      return related;
    },
    async edit(ticketKey, { title, description }) {
      if (title === undefined && description === undefined) {
        throw new PortError('ticketSource', 'edit', 'invalid', 'an edit names a title, a description, or both');
      }
      const edited = store.change((world) => {
        const ticket = find(world, 'edit', ticketKey);
        if (title !== undefined) ticket.title = title;
        if (description !== undefined) ticket.description = description;
        return { ticketKey, url: `fake://tickets/${ticketKey}`, raw: bare(ticket) };
      });
      const fields: ('title' | 'description')[] = [];
      if (title !== undefined) fields.push('title');
      if (description !== undefined) fields.push('description');
      emit({ type: 'ticket:edited', ticketKey, fields });
      return edited;
    },
    async attach(ticketKey, file) {
      checkAttachment(file);
      const name = file.title ?? file.name;
      const attached = store.change((world) => {
        const ticket = find(world, 'attach', ticketKey);
        const url = `fake://tickets/${ticketKey}/attachments/${ticket.attachments.length + 1}`;
        const attachment = { name, url, mimeType: file.contentType };
        ticket.attachments.push({ ...attachment, base64: Buffer.from(file.bytes).toString('base64') });
        return { url, raw: structuredClone(attachment) };
      });
      const { contentType, bytes } = file;
      emit({ type: 'ticket:attached', ticketKey, name, contentType, size: bytes.byteLength, url: attached.url });
      return attached;
    },
    hosts: (url) => HOSTED.test(url),
    async download(ticketKey, url, options) {
      if (!HOSTED.test(url)) {
        throw new PortError('ticketSource', 'download', 'invalid', 'not a file the fake ticket source stores');
      }
      if (options?.signal?.aborted) throw fetchInterrupted('download', url);
      const stored = find(store.read(), 'download', ticketKey).attachments.find((each) => each.url === url);
      if (stored === undefined) {
        throw new PortError('ticketSource', 'download', 'not_found', `${ticketKey} has no attachment at ${url}`);
      }
      if (stored.answer === 'unavailable') {
        throw new PortError('ticketSource', 'download', 'unavailable', 'fake: download refused (scripted)');
      }
      const max = options?.maxBytes ?? MAX_ATTACHMENT_BYTES;
      const bytes =
        stored.base64 !== undefined
          ? new Uint8Array(Buffer.from(stored.base64, 'base64'))
          : stored.content !== undefined
            ? new TextEncoder().encode(stored.content)
            : undefined;
      const size = stored.size ?? bytes?.byteLength ?? 0;
      if (size > max) throw new PortError('ticketSource', 'download', 'invalid', overCap(size, max));
      if (bytes === undefined) {
        throw new PortError('ticketSource', 'download', 'not_found', `the fake holds no bytes for ${url}`);
      }
      const { mimeType: contentType } = stored;
      emit({
        type: 'ticket:downloaded',
        ticketKey,
        name: stored.name,
        ...(contentType === undefined ? {} : { contentType }),
        size,
        url,
      });
      return { bytes, size, ...(contentType === undefined ? {} : { contentType }) };
    },
    capabilities: () => ({
      comments: true,
      links: true,
      attachments: true,
      moves: ['unstarted', 'in-progress', 'in-review', 'done', 'canceled'],
    }),
  };
}
