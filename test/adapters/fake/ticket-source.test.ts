// The fake TicketSource: the port suite over a copy of the fixture seed, then what only the fake does (D1, D8, D14).
import { afterEach, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeTicketSource } from '../../../src/adapters/fake/ticket-source';
import { Created, type Ticket, type TicketMove, type TicketState } from '../../../src/ports/types';
import { captureEvents, eventIssues, messageOf, parseIssues, portFailure, rejection } from '../../helpers/ports';
import { ticketSourceSuite } from '../../ports/ticket-source.suite';

const FIXTURES = join(import.meta.dir, '..', '..', 'fixtures');
const SEED = join(FIXTURES, 'repo', '.sail', 'fake', 'tickets.json');
const GOLDEN_TICKET = join(
  FIXTURES,
  'runs',
  'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N',
  '00-intake',
  'call-1',
  'out',
  'ticket.json',
);

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sail-fake-tickets-'));
  dirs.push(dir);
  return dir;
}

/** A copy of the fixture seed, naming the labels its team has when `labels` is given, and a state file in a folder that doesn't exist yet. */
function files(labels?: string[]): { seed: string; state: string } {
  const dir = tempDir();
  const seed = join(dir, 'tickets.json');
  if (labels === undefined) copyFileSync(SEED, seed);
  else writeFileSync(seed, JSON.stringify({ labels, ...JSON.parse(readFileSync(SEED, 'utf8')) }));
  return { seed, state: join(dir, 'state', 'tickets.json') };
}

/** A seed holding `tickets`, each with nothing but its key, state and labels of its own. */
function seedOf(tickets: { ticketKey: string; state: TicketState; labels: string[] }[]): string {
  const seed = join(tempDir(), 'tickets.json');
  const full = tickets.map((ticket) => ({
    ...ticket,
    title: `Ticket ${ticket.ticketKey}`,
    description: '',
    comments: [],
    links: [],
    attachments: [],
  }));
  writeFileSync(seed, JSON.stringify({ tickets: full }));
  return seed;
}

const keys = (tickets: readonly Ticket[]): string[] => tickets.map((ticket) => ticket.ticketKey);

ticketSourceSuite('fake', async (emit) => ({
  adapter: createFakeTicketSource({ ...files(['sail', 'cli', 'Bug']), emit }),
  world: {
    label: 'sail',
    designated: 'FAKE-1',
    started: 'FAKE-2',
    undesignated: 'FAKE-3',
    missing: 'FAKE-99',
    spareLabel: 'Bug',
    unknownLabel: 'no-such-label',
    refs: [
      ['FAKE-1', 'FAKE-1'],
      ['fake://tickets/FAKE-12', 'FAKE-12'],
    ],
  },
}));

test("addLabel gives the label in the team's own spelling, however it is written, and adds nothing the ticket carries under another case", async () => {
  const source = createFakeTicketSource(files(['sail', 'cli', 'Bug']));
  expect(source.scope).toBeUndefined();
  expect((await source.addLabel('FAKE-1', 'bug')).labels).toEqual(['sail', 'Bug']);
  expect((await source.addLabel('FAKE-1', 'BUG')).labels).toEqual(['sail', 'Bug']);
  expect((await source.removeLabel('FAKE-1', 'SAIL')).labels).toEqual(['Bug']);
});

test('a seed without labels knows every label: addLabel adds any name, and a change made through one instance is read by the next', async () => {
  const world = files();
  const source = createFakeTicketSource(world);
  expect((await source.addLabel('FAKE-3', 'anything-at-all')).labels).toEqual(['anything-at-all']);
  expect((await createFakeTicketSource(world).get('FAKE-3')).labels).toEqual(['anything-at-all']);
});

test("an unknown label's refusal says which label it is: no label <name>", async () => {
  const source = createFakeTicketSource(files(['sail']));
  const error = await rejection(source.addLabel('FAKE-1', 'no-such-label'));
  expect([portFailure(error), messageOf(error)]).toEqual([
    { port: 'ticketSource', op: 'addLabel', code: 'invalid' },
    'ticketSource.addLabel: no label no-such-label',
  ]);
});

test('a claim made through one instance is read by a new one on the same state file, and the seed is unchanged', async () => {
  const world = files();
  const seed = readFileSync(world.seed, 'utf8');
  await createFakeTicketSource(world).claim('FAKE-1');

  const next = createFakeTicketSource(world);
  expect((await next.get('FAKE-1')).state).toEqual({ type: 'started', name: 'In Progress' });
  expect(keys(await next.listDesignated('sail'))).toEqual([]);
  expect(readFileSync(world.seed, 'utf8')).toBe(seed);
});

test("the fixture seed's FAKE-1 is the golden ticket before its run's claim commented on it, read without creating the state file", async () => {
  const state = join(tempDir(), 'tickets.json');
  const source = createFakeTicketSource({ seed: SEED, state });
  const { title, description, url, labels, comments } = await source.get('FAKE-1');
  const golden = JSON.parse(readFileSync(GOLDEN_TICKET, 'utf8'));
  expect({ title, description, url, labels, comments }).toEqual({
    title: golden.title,
    description: golden.description,
    url: golden.url,
    labels: golden.labels,
    comments: golden.comments.slice(0, -1),
  });
  expect(golden.comments.at(-1)).toMatchObject({
    author: 'sail',
    body: 'sail run FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N started',
  });
  expect(keys(await source.listDesignated('sail'))).toEqual(['FAKE-1']);
  expect(existsSync(state)).toBe(false);
});

test('listDesignated lists only designated unstarted tickets, in ticket-key order', async () => {
  const todo: TicketState = { type: 'unstarted', name: 'Todo' };
  const seed = seedOf([
    { ticketKey: 'FAKE-10', state: todo, labels: ['sail'] },
    { ticketKey: 'FAKE-2', state: { type: 'unstarted', name: 'Backlog' }, labels: ['sail', 'cli'] },
    { ticketKey: 'FAKE-3', state: { type: 'completed', name: 'Done' }, labels: ['sail'] },
    { ticketKey: 'FAKE-4', state: { type: 'canceled', name: 'Canceled' }, labels: ['sail'] },
    { ticketKey: 'FAKE-5', state: todo, labels: ['other'] },
  ]);
  const source = createFakeTicketSource({ seed, state: join(tempDir(), 'state.json') });
  expect(keys(await source.listDesignated('sail'))).toEqual(['FAKE-2', 'FAKE-10']);
});

test("a seed that isn't JSON, or holds a ticket without a title, is invalid, naming the file", async () => {
  const dir = tempDir();
  const notJson = join(dir, 'not-json.json');
  writeFileSync(notJson, '{ "tickets": [');
  const untitled = seedOf([{ ticketKey: 'FAKE-1', state: { type: 'unstarted', name: 'Todo' }, labels: [] }]);
  const text = JSON.parse(readFileSync(untitled, 'utf8'));
  delete text.tickets[0].title;
  writeFileSync(untitled, JSON.stringify(text));

  const errors = [
    await rejection(createFakeTicketSource({ seed: notJson, state: join(dir, 'state.json') }).get('FAKE-1')),
    await rejection(createFakeTicketSource({ seed: untitled, state: join(dir, 'state.json') }).get('FAKE-1')),
  ];
  expect(errors.map(portFailure)).toEqual([
    { port: 'ticketSource', op: 'read', code: 'invalid' },
    { port: 'ticketSource', op: 'read', code: 'invalid' },
  ]);
  expect(messageOf(errors[0])).toStartWith(`ticketSource.read: ${notJson}: `);
  expect(messageOf(errors[1])).toStartWith(`ticketSource.read: ${untitled}: `);
  expect(messageOf(errors[1])).toContain('title');
});

test("the fake supports all five moves, and each lands on the fake's state of that name", async () => {
  const source = createFakeTicketSource(files());
  const moves: TicketMove[] = ['unstarted', 'in-progress', 'in-review', 'done', 'canceled'];
  expect(source.capabilities()).toEqual({ comments: true, links: true, attachments: true, moves });
  const states: TicketState[] = [];
  for (const move of moves) states.push((await source.update('FAKE-1', { state: move })).state);
  expect(states).toEqual([
    { type: 'unstarted', name: 'Todo' },
    { type: 'started', name: 'In Progress' },
    { type: 'started', name: 'In Review' },
    { type: 'completed', name: 'Done' },
    { type: 'canceled', name: 'Canceled' },
  ]);
});

test("a comment is sail's, numbered after the ticket's own comments", async () => {
  const source = createFakeTicketSource(files());
  const posted = await source.comment('FAKE-1', 'Pull request opened.');
  expect({ id: posted.id, url: posted.url }).toEqual({ id: 'comment-2', url: 'fake://tickets/FAKE-1#comment-2' });
  const { author, body } = (await source.get('FAKE-1')).comments.at(-1) ?? {};
  expect({ author, body }).toEqual({ author: 'sail', body: 'Pull request opened.' });
});

test('parseKey takes a FAKE ticket key or its fake:// URL, whole, and nothing else', () => {
  const source = createFakeTicketSource(files());
  const refs = [
    'FAKE-7',
    'fake://tickets/FAKE-7',
    'ADW-7',
    'FAKE-7x',
    'fake://tickets/FAKE-7/x',
    'https://example.com/FAKE-7',
  ];
  expect(refs.map((ref) => source.parseKey(ref))).toEqual([
    'FAKE-7',
    'FAKE-7',
    undefined,
    undefined,
    undefined,
    undefined,
  ]);
});

test('create files a ticket keyed one past the highest FAKE number, unstarted in Todo with its labels and nothing else, and emits ticket:created', async () => {
  const todo: TicketState = { type: 'unstarted', name: 'Todo' };
  const seed = seedOf([
    { ticketKey: 'FAKE-2', state: todo, labels: [] },
    { ticketKey: 'FAKE-10', state: { type: 'completed', name: 'Done' }, labels: ['sail'] },
  ]);
  const state = join(tempDir(), 'state.json');
  const capture = captureEvents();
  const source = createFakeTicketSource({ seed, state, emit: capture.emit });
  const created = await source.create({ title: 'Follow up', description: 'Do the rest.', labels: ['sail', 'bug'] });
  expect(parseIssues(Created, created)).toEqual([]);
  expect({ ticketKey: created.ticketKey, url: created.url }).toEqual({
    ticketKey: 'FAKE-11',
    url: 'fake://tickets/FAKE-11',
  });
  const { raw: _, ...ticket } = await createFakeTicketSource({ seed, state }).get('FAKE-11');
  expect(ticket).toEqual({
    ticketKey: 'FAKE-11',
    title: 'Follow up',
    url: 'fake://tickets/FAKE-11',
    description: 'Do the rest.',
    state: todo,
    labels: ['sail', 'bug'],
    comments: [],
    links: [],
    attachments: [],
  });
  expect(capture.events).toEqual([
    { type: 'ticket:created', ticketKey: 'FAKE-11', title: 'Follow up', url: 'fake://tickets/FAKE-11' },
  ]);
  expect(eventIssues(capture.stamped('publish#1/open'))).toEqual([]);
  expect(eventIssues(capture.stamped())).toEqual([]);
});

test('a second create on a new instance numbers after the first, and a create in an empty world is FAKE-1', async () => {
  const world = {
    seed: seedOf([{ ticketKey: 'FAKE-3', state: { type: 'unstarted', name: 'Todo' }, labels: [] }]),
    state: join(tempDir(), 'state.json'),
  };
  await createFakeTicketSource(world).create({ title: 'One', description: 'a', labels: [] });
  const second = await createFakeTicketSource(world).create({ title: 'Two', description: 'b', labels: [] });
  expect(second.ticketKey).toBe('FAKE-5');

  const empty = createFakeTicketSource({ seed: seedOf([]), state: join(tempDir(), 'state.json') });
  expect((await empty.create({ title: 'First', description: 'c', labels: [] })).ticketKey).toBe('FAKE-1');
});

// pickUp: the states a designated ticket is picked up from.

const TODO_STATE: TicketState = { type: 'unstarted', name: 'Todo' };
const BACKLOG_STATE: TicketState = { type: 'unstarted', name: 'Backlog' };

function pickingUp(pickUp: string[]) {
  const seed = seedOf([
    { ticketKey: 'FAKE-1', state: TODO_STATE, labels: ['sail'] },
    { ticketKey: 'FAKE-2', state: BACKLOG_STATE, labels: ['sail'] },
  ]);
  return createFakeTicketSource({ seed, state: join(tempDir(), 'state.json'), pickUp });
}

test('with pickUp [Todo], listDesignated gives the Todo ticket and not the Backlog one', async () => {
  expect(keys(await pickingUp(['Todo']).listDesignated('sail'))).toEqual(['FAKE-1']);
});

test('with pickUp [Todo], canPickUp holds for a Todo ticket and not for a Backlog one, and without pickUp for both', async () => {
  const picky = pickingUp(['Todo']);
  const [todo, backlog] = await Promise.all([picky.get('FAKE-1'), picky.get('FAKE-2')]);
  const open = createFakeTicketSource({
    seed: seedOf([]),
    state: join(tempDir(), 'state.json'),
  });
  expect([picky.canPickUp(todo), picky.canPickUp(backlog), open.canPickUp(backlog)]).toEqual([true, false, true]);
});

test('with pickUp [Todo], claiming the Backlog ticket takes nothing and changes nothing, and claiming the Todo one takes', async () => {
  const source = pickingUp(['Todo']);
  const refused = await source.claim('FAKE-2');
  expect([refused.claimed, refused.state, (await source.get('FAKE-2')).state]).toEqual([
    false,
    BACKLOG_STATE,
    BACKLOG_STATE,
  ]);
  expect((await source.claim('FAKE-1')).claimed).toBe(true);
});

test('with pickUp [Backlog, Todo], the unstarted move lands on Backlog, and without pickUp on Todo', async () => {
  const picky = pickingUp(['Backlog', 'Todo']);
  expect((await picky.update('FAKE-1', { state: 'unstarted' })).state).toEqual(BACKLOG_STATE);
  const open = createFakeTicketSource(files());
  expect((await open.update('FAKE-1', { state: 'unstarted' })).state).toEqual(TODO_STATE);
});

test('a seeded priority comes back from get and listDesignated, and a seed without one returns no priority', async () => {
  const seed = join(tempDir(), 'tickets.json');
  const ticket = (ticketKey: string, extra: object) => ({
    ticketKey,
    title: ticketKey,
    description: '',
    state: { type: 'unstarted', name: 'Todo' },
    labels: ['sail'],
    comments: [],
    links: [],
    attachments: [],
    ...extra,
  });
  writeFileSync(seed, JSON.stringify({ tickets: [ticket('FAKE-1', { priority: 'high' }), ticket('FAKE-2', {})] }));
  const source = createFakeTicketSource({ seed, state: join(tempDir(), 'state.json') });
  expect((await source.get('FAKE-1')).priority).toBe('high');
  expect('priority' in (await source.get('FAKE-2'))).toBe(false);
  expect((await source.listDesignated('sail')).map((each) => [each.ticketKey, each.priority])).toEqual([
    ['FAKE-1', 'high'],
    ['FAKE-2', undefined],
  ]);
});

/** A seed holding FAKE-1 alone, with `extra` fields (scripted answers) on it. */
function scriptedSeed(extra: object): { seed: string; state: string } {
  const seed = join(tempDir(), 'tickets.json');
  const ticket = {
    ticketKey: 'FAKE-1',
    title: 'Scripted',
    description: '',
    state: { type: 'started', name: 'In Progress' },
    labels: ['sail'],
    comments: [],
    links: [],
    attachments: [],
    ...extra,
  };
  writeFileSync(seed, JSON.stringify({ tickets: [ticket] }));
  return { seed, state: join(tempDir(), 'state.json') };
}

test("a ticket's scripted comment answers are read per call, the last repeating: ok then unavailable posts the first comment and refuses every later one, changing nothing", async () => {
  const { events, emit } = captureEvents();
  const source = createFakeTicketSource({ ...scriptedSeed({ answers: { comment: ['ok', 'unavailable'] } }), emit });
  await source.comment('FAKE-1', 'first');
  for (const body of ['second', 'third']) {
    expect(portFailure(await rejection(source.comment('FAKE-1', body)))).toEqual({
      port: 'ticketSource',
      op: 'comment',
      code: 'unavailable',
    });
  }
  expect((await source.get('FAKE-1')).comments.map((each) => each.body)).toEqual(['first']);
  expect(events.filter((event) => event.type === 'ticket:commented')).toHaveLength(1);
});

test("a scripted update answer of unavailable refuses the move and leaves the ticket's state", async () => {
  const { events, emit } = captureEvents();
  const source = createFakeTicketSource({ ...scriptedSeed({ answers: { update: ['unavailable'] } }), emit });
  expect(portFailure(await rejection(source.update('FAKE-1', { state: 'in-review' })))).toEqual({
    port: 'ticketSource',
    op: 'update',
    code: 'unavailable',
  });
  expect((await source.get('FAKE-1')).state).toEqual({ type: 'started', name: 'In Progress' });
  expect(events.filter((event) => event.type === 'ticket:updated')).toHaveLength(0);
});

test('the scripted count carries to a new instance on the same state file', async () => {
  const world = scriptedSeed({ answers: { comment: ['ok', 'unavailable'] } });
  await createFakeTicketSource(world).comment('FAKE-1', 'first');
  const next = createFakeTicketSource(world);
  expect(portFailure(await rejection(next.comment('FAKE-1', 'second')))).toEqual({
    port: 'ticketSource',
    op: 'comment',
    code: 'unavailable',
  });
});

test("a ticket's raw leaves out its answers and reads", async () => {
  const source = createFakeTicketSource(scriptedSeed({ answers: { comment: ['ok'] } }));
  await source.comment('FAKE-1', 'first');
  const ticket = await source.get('FAKE-1');
  expect(Object.keys(ticket.raw as object)).not.toContain('answers');
  expect(Object.keys(ticket.raw as object)).not.toContain('reads');
  expect('answers' in ticket).toBe(false);
  expect('reads' in ticket).toBe(false);
  const listed = (await source.list({ label: 'sail' }))[0];
  expect(Object.keys(listed?.raw as object)).not.toContain('answers');
});

test('a scripted removeLabel answer of unavailable refuses the call, keeps the label and emits nothing, then ok removes it', async () => {
  const { events, emit } = captureEvents();
  const source = createFakeTicketSource({
    ...scriptedSeed({ answers: { removeLabel: ['unavailable', 'ok'] } }),
    emit,
  });
  expect(portFailure(await rejection(source.removeLabel('FAKE-1', 'sail')))).toEqual({
    port: 'ticketSource',
    op: 'removeLabel',
    code: 'unavailable',
  });
  expect((await source.get('FAKE-1')).labels).toEqual(['sail']);
  expect(events.filter((event) => event.type === 'ticket:unlabelled')).toHaveLength(0);
  await source.removeLabel('FAKE-1', 'sail');
  expect((await source.get('FAKE-1')).labels).toEqual([]);
  expect(events.filter((event) => event.type === 'ticket:unlabelled')).toHaveLength(1);
});

test('a scripted addLabel answer of unavailable refuses the call, and the count carries to a new instance on the same state file', async () => {
  const world = scriptedSeed({ answers: { addLabel: ['unavailable', 'ok'] } });
  expect(portFailure(await rejection(createFakeTicketSource(world).addLabel('FAKE-1', 'sail')))).toEqual({
    port: 'ticketSource',
    op: 'addLabel',
    code: 'unavailable',
  });
  const next = createFakeTicketSource(world);
  expect((await next.addLabel('FAKE-1', 'sail')).labels).toEqual(['sail']);
});

test("a label answer script leaves the ticket's other calls and its raw untouched", async () => {
  const source = createFakeTicketSource(scriptedSeed({ answers: { removeLabel: ['unavailable'] } }));
  await source.comment('FAKE-1', 'first');
  const ticket = await source.get('FAKE-1');
  expect(ticket.comments.map((each) => each.body)).toEqual(['first']);
  expect(Object.keys(ticket.raw as object)).not.toContain('answers');
});

/** A seed of tickets, each Todo, `prerequisites` as seeded keys. */
function prerequisiteSeed(): { seed: string; state: string } {
  const dir = tempDir();
  const seed = join(dir, 'tickets.json');
  const todo = { type: 'unstarted', name: 'Todo' };
  const ticket = (ticketKey: string, extra: object = {}) => ({
    ticketKey,
    title: `Ticket ${ticketKey}`,
    description: '',
    state: todo,
    labels: ['sail'],
    comments: [],
    links: [],
    attachments: [],
    ...extra,
  });
  writeFileSync(
    seed,
    JSON.stringify({
      tickets: [
        ticket('FAKE-1'),
        ticket('FAKE-2', { prerequisites: ['FAKE-1'] }),
        ticket('FAKE-3', { prerequisites: ['FAKE-99'] }),
        ticket('FAKE-6'),
        ticket('FAKE-7'),
      ],
    }),
  );
  return { seed, state: join(dir, 'state', 'tickets.json') };
}

test('a seeded prerequisite is reported with its current state, and with its new one after it moves', async () => {
  const source = createFakeTicketSource(prerequisiteSeed());
  expect((await source.get('FAKE-2')).prerequisites).toEqual([
    { ticketKey: 'FAKE-1', state: { type: 'unstarted', name: 'Todo' } },
  ]);
  await source.update('FAKE-1', { state: 'done' });
  expect((await source.get('FAKE-2')).prerequisites).toEqual([
    { ticketKey: 'FAKE-1', state: { type: 'completed', name: 'Done' } },
  ]);
  const listed = (await source.listDesignated('sail')).find((each) => each.ticketKey === 'FAKE-2');
  expect(listed?.prerequisites).toEqual([{ ticketKey: 'FAKE-1', state: { type: 'completed', name: 'Done' } }]);
});

test('a seeded prerequisite no ticket of the world has is reported with no state', async () => {
  const source = createFakeTicketSource(prerequisiteSeed());
  expect((await source.get('FAKE-3')).prerequisites).toEqual([{ ticketKey: 'FAKE-99' }]);
});

test('relate blocks makes the blocking ticket a prerequisite of the other, once however often it is made', async () => {
  const source = createFakeTicketSource(prerequisiteSeed());
  await source.relate('FAKE-6', { kind: 'blocks', to: 'FAKE-7' });
  await source.relate('FAKE-6', { kind: 'blocks', to: 'FAKE-7' });
  expect((await source.get('FAKE-7')).prerequisites).toEqual([
    { ticketKey: 'FAKE-6', state: { type: 'unstarted', name: 'Todo' } },
  ]);
  expect('prerequisites' in (await source.get('FAKE-6'))).toBe(false);
  await source.relate('FAKE-1', { kind: 'related', to: 'FAKE-6' });
  expect('prerequisites' in (await source.get('FAKE-6'))).toBe(false);
});

test('relate related on a seeded prerequisite pair answers the block and adds no link to either ticket', async () => {
  const source = createFakeTicketSource(prerequisiteSeed());
  const answer = await source.relate('FAKE-2', { kind: 'related', to: 'FAKE-1' });
  expect([answer.ticketKey, answer.kind, answer.to]).toEqual(['FAKE-1', 'blocks', 'FAKE-2']);
  expect([(await source.get('FAKE-1')).links, (await source.get('FAKE-2')).links]).toEqual([[], []]);
  expect((await source.get('FAKE-2')).prerequisites?.map((p) => p.ticketKey)).toEqual(['FAKE-1']);
});

test('a ticket without prerequisites has no prerequisites key', async () => {
  const source = createFakeTicketSource(prerequisiteSeed());
  expect('prerequisites' in (await source.get('FAKE-1'))).toBe(false);
});

// Downloads.

/** A seed whose FAKE-1 holds `attachments` as a seed writes them. */
function seedWithFiles(attachments: object[]): { seed: string; state: string } {
  const dir = tempDir();
  const seed = join(dir, 'tickets.json');
  writeFileSync(
    seed,
    JSON.stringify({
      tickets: [
        {
          ticketKey: 'FAKE-1',
          title: 'Ticket',
          description: '',
          state: { type: 'unstarted', name: 'Todo' },
          labels: [],
          comments: [],
          links: [],
          attachments,
        },
      ],
    }),
  );
  return { seed, state: join(dir, 'state.json') };
}

const URL_1 = 'fake://tickets/FAKE-1/attachments/1';

test('download serves a seeded file from its content or its base64, with its mime type and name, and emits ticket:downloaded', async () => {
  const capture = captureEvents();
  const source = createFakeTicketSource({
    ...seedWithFiles([
      { name: 'note.txt', url: URL_1, mimeType: 'text/plain', content: 'héllo' },
      { name: 'shot.png', url: 'fake://tickets/FAKE-1/attachments/2', mimeType: 'image/png', base64: 'iVBORw0KGgo=' },
    ]),
    emit: capture.emit,
  });
  const text = await source.download('FAKE-1', URL_1);
  const image = await source.download('FAKE-1', 'fake://tickets/FAKE-1/attachments/2');
  expect([new TextDecoder().decode(text.bytes), text.size, text.contentType]).toEqual(['héllo', 6, 'text/plain']);
  expect([[...image.bytes], image.size, image.contentType]).toEqual([
    [137, 80, 78, 71, 13, 10, 26, 10],
    8,
    'image/png',
  ]);
  expect(capture.events).toEqual([
    {
      type: 'ticket:downloaded',
      ticketKey: 'FAKE-1',
      name: 'note.txt',
      contentType: 'text/plain',
      size: 6,
      url: URL_1,
    },
    {
      type: 'ticket:downloaded',
      ticketKey: 'FAKE-1',
      name: 'shot.png',
      contentType: 'image/png',
      size: 8,
      url: 'fake://tickets/FAKE-1/attachments/2',
    },
  ]);
  expect(eventIssues(capture.stamped('intake#1'))).toEqual([]);
});

test('download refuses a seeded size over the cap as invalid, naming it, and a scripted unavailable as unavailable, emitting nothing', async () => {
  const capture = captureEvents();
  const source = createFakeTicketSource({
    ...seedWithFiles([
      { name: 'video.mov', url: URL_1, size: 89128960 },
      { name: 'gone.png', url: 'fake://tickets/FAKE-1/attachments/2', answer: 'unavailable', content: 'x' },
    ]),
    emit: capture.emit,
  });
  const big = await rejection(source.download('FAKE-1', URL_1));
  const gone = await rejection(source.download('FAKE-1', 'fake://tickets/FAKE-1/attachments/2'));
  expect([portFailure(big), messageOf(big)]).toEqual([
    { port: 'ticketSource', op: 'download', code: 'invalid' },
    'ticketSource.download: 85 MiB, over the 20 MiB cap',
  ]);
  expect(portFailure(gone)).toEqual({ port: 'ticketSource', op: 'download', code: 'unavailable' });
  expect(capture.events).toEqual([]);
});

test('download of a hosted URL the ticket lacks, or one with no bytes behind it, is not_found, and of an unknown ticket too', async () => {
  const source = createFakeTicketSource(seedWithFiles([{ name: 'empty', url: URL_1 }]));
  const failures = [];
  for (const [key, url] of [
    ['FAKE-1', URL_1],
    ['FAKE-1', 'fake://tickets/FAKE-1/attachments/9'],
    ['FAKE-7', URL_1],
  ] as const) {
    failures.push((portFailure(await rejection(source.download(key, url))) as { code: string }).code);
  }
  expect(failures).toEqual(['not_found', 'not_found', 'not_found']);
});

test("get shows a seeded file as the port's attachment, without its content, base64, size or answer, in the ticket and its raw", async () => {
  const source = createFakeTicketSource(
    seedWithFiles([
      { name: 'n.txt', url: URL_1, mimeType: 'text/plain', content: 'x', base64: 'eA==', size: 1, answer: 'ok' },
    ]),
  );
  const ticket = await source.get('FAKE-1');
  expect(ticket.attachments).toEqual([{ name: 'n.txt', url: URL_1, mimeType: 'text/plain' }]);
  expect((ticket.raw as { attachments: unknown }).attachments).toEqual([
    { name: 'n.txt', url: URL_1, mimeType: 'text/plain' },
  ]);
});

test('hosts is true for a fake upload URL and false for a link, another scheme and a lookalike', () => {
  const source = createFakeTicketSource(files());
  const urls = [
    URL_1,
    'https://www.figma.com/file/abc',
    'fake://tickets/FAKE-1',
    'fake://tickets/FAKE-1/attachments/1/../x',
    'fake://tickets/FAKE-1/attachments/x',
  ];
  expect(urls.map((url) => source.hosts(url))).toEqual([true, false, false, false, false]);
});
