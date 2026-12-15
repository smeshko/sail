// The focused subject: three sources, the one that changed last wins, and a source set to what it holds is no change.
import { describe, expect, test } from 'bun:test';
import type { IndexRepo } from '../../../src/dashboard/files';
import type { Subject } from '../../../src/dashboard/page/action-registry';
import { inboxRow } from '../../../src/dashboard/page/cursor';
import { focused, openSubject, sameSubject, setFocus, subjectFrom } from '../../../src/dashboard/page/focus';
import type { PageHost } from '../../../src/dashboard/page/host';
import { createStore, type Store } from '../../../src/dashboard/page/store';
import { initialUi } from '../../../src/dashboard/page/ui-state';

const run: Subject = { kind: 'run', repo: 'alpha', runId: 'FAKE-1-x' };
const other: Subject = { kind: 'run', repo: 'alpha', runId: 'FAKE-2-y' };
const item: Subject = { kind: 'item', repo: 'beta', workflow: 'ticket-to-pr', item: 'ticket:FAKE-5' };

test('with no source held there is no focused subject', () => {
  expect(focused(initialUi(0))).toBeUndefined();
});

test('the hover source is the subject while it is the only one held', () => {
  const ui = initialUi(0);
  setFocus(ui, 'hover', run);
  expect(focused(ui)).toEqual(run);
});

test('the cursor source is the subject while it is the only one held', () => {
  const ui = initialUi(0);
  setFocus(ui, 'cursor', item);
  expect(focused(ui)).toEqual(item);
});

test('the open source is the subject while it is the only one held', () => {
  const ui = initialUi(0);
  setFocus(ui, 'open', run);
  expect(focused(ui)).toEqual(run);
});

test('the last changed wins: a cursor after a hover, then a hover of another', () => {
  const ui = initialUi(0);
  setFocus(ui, 'open', run);
  setFocus(ui, 'hover', other);
  expect(focused(ui)).toEqual(other);
  setFocus(ui, 'cursor', item);
  expect(focused(ui)).toEqual(item);
  setFocus(ui, 'hover', run);
  expect(focused(ui)).toEqual(run);
});

test('a source set to what it holds is no change', () => {
  const ui = initialUi(0);
  setFocus(ui, 'cursor', item);
  setFocus(ui, 'hover', run);
  const seq = ui.focus.seq;
  setFocus(ui, 'cursor', { ...item });
  expect(ui.focus.seq).toBe(seq);
  expect(focused(ui)).toEqual(run);
});

test('clearing the latest source gives the next latest', () => {
  const ui = initialUi(0);
  setFocus(ui, 'open', run);
  setFocus(ui, 'hover', item);
  setFocus(ui, 'hover', undefined);
  expect(focused(ui)).toEqual(run);
  setFocus(ui, 'open', undefined);
  expect(focused(ui)).toBeUndefined();
});

test('two subjects are the same only when every field is', () => {
  expect(sameSubject(run, { ...run })).toBe(true);
  expect(sameSubject(run, other)).toBe(false);
  expect(sameSubject(undefined, undefined)).toBe(true);
  expect(sameSubject(run, undefined)).toBe(false);
});

test('subjectFrom reads a row by its data-subject, and a row that names no known kind is none', () => {
  expect(subjectFrom({ subject: 'run', repo: 'alpha', run: 'FAKE-1-x' })).toEqual(run);
  expect(subjectFrom({ subject: 'item', repo: 'beta', workflow: 'ticket-to-pr', item: 'ticket:FAKE-5' })).toEqual(item);
  expect(subjectFrom({ subject: 'workflow', repo: 'beta', workflow: 'w' })).toEqual({
    kind: 'workflow',
    repo: 'beta',
    workflow: 'w',
  });
  expect(subjectFrom({ subject: 'repo', repo: 'beta' })).toEqual({ kind: 'repo', repo: 'beta' });
  expect(subjectFrom({ subject: 'none' })).toBeUndefined();
  expect(subjectFrom({ repo: 'beta' })).toBeUndefined();
  expect(subjectFrom(undefined)).toBeUndefined();
});

describe('with the ticket view open over a run (ADW-623, review R4)', () => {
  const host = {
    load: () => undefined,
    save: () => {},
    setTheme: () => {},
    offset: () => 0,
    start: () => ({}),
    now: () => 0,
    later: () => 0,
    cancel: () => {},
    narrow: () => false,
    connect: () => ({ close: () => {} }),
    get: () => new Promise(() => {}),
  } as unknown as PageHost;
  const opened = () => {
    const store = createStore(host);
    store.start = undefined;
    store.index = [
      {
        name: 'alpha',
        remote: null,
        queues: [],
        runs: [
          {
            runId: 'FAKE-1-x',
            status: { status: 'failed', stopReason: 'stage_error' },
            startedAt: '2026-10-01T08:00:00Z',
            workflow: 'flow@1',
            ofTicket: 'FAKE-1',
          },
        ],
      },
    ] as unknown as IndexRepo[];
    store.ui.view = 'inbox';
    store.run = { repo: 'alpha', runId: 'FAKE-1-x' } as Store['run'];
    return store;
  };

  test('the open run is the open subject and its Inbox row is the one keys act on, until the ticket view covers it', () => {
    const store = opened();
    expect(openSubject(store)).toEqual(run);
    expect(inboxRow(store)?.item.opens).toEqual({ repo: 'alpha', runId: 'FAKE-1-x' });
    store.ui.ticket = 'alpha/FAKE-1';
    expect(openSubject(store)).toBeUndefined();
    expect(inboxRow(store)).toBeUndefined();
  });
});
