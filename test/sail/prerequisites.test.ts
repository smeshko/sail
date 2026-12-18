// The prerequisite rule sail's own scripts share, which mirrors the ticket-source port's.
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { openPrerequisites as portOpen } from '../../src/ports/ticket-source';

// biome-ignore lint/suspicious/noExplicitAny: the library is plain JavaScript, with no declarations
type Fn = (...args: any[]) => any;
const { heldByGroom, openPrerequisites, waitingOnText, waitsMarker } = (await import(
  join(import.meta.dir, '../../packages/sail-workflows/lib/prerequisites.mjs')
)) as { heldByGroom: Fn; openPrerequisites: Fn; waitingOnText: Fn; waitsMarker: Fn };

const pre = (ticketKey: string, type?: string) => ({
  ticketKey,
  ...(type === undefined ? {} : { state: { type, name: type } }),
});

test('openPrerequisites keeps started, unstarted and stateless ones and drops completed and canceled', () => {
  const ticket = {
    prerequisites: [
      pre('A-1', 'completed'),
      pre('A-2', 'canceled'),
      pre('A-3', 'started'),
      pre('A-4', 'unstarted'),
      pre('A-5'),
    ],
  };
  const open = openPrerequisites(ticket);
  expect(open.map((each: { ticketKey: string }) => each.ticketKey)).toEqual(['A-3', 'A-4', 'A-5']);
  // biome-ignore lint/suspicious/noExplicitAny: a minimal prerequisite shape
  expect(open).toEqual(portOpen(ticket as any));
});

test('openPrerequisites of a ticket with no prerequisites is empty', () => {
  expect(openPrerequisites({})).toEqual([]);
});

test('waitingOnText names an unreadable prerequisite as such', () => {
  expect(waitingOnText([pre('A-3', 'started'), pre('A-5')])).toEqual(['A-3', 'A-5 (unreadable)']);
});

test('waitsMarker lists the keys without the unreadable suffix', () => {
  expect(waitsMarker(['A-3', 'A-5 (unreadable)'])).toBe('<!-- sail:groom-waits A-3 A-5 -->');
});

const groomed = (extra = '') => `Report.\n\n${extra}sail run R1 groomed this ticket.\n`;
const held = groomed(`${waitsMarker(['A-3', 'A-4'])}\n`);

test('heldByGroom is null without a groom comment', () => {
  expect(heldByGroom([])).toBeNull();
  expect(heldByGroom([{ body: waitsMarker(['A-3']) }])).toBeNull();
});

test('heldByGroom is null when the latest groom comment has no marker', () => {
  expect(heldByGroom([{ body: groomed() }])).toBeNull();
});

test('heldByGroom ignores an older held comment once a newer groom comment is unheld', () => {
  expect(heldByGroom([{ body: held }, { body: 'chat' }, { body: groomed() }])).toBeNull();
});

test('heldByGroom returns the keys the marker names', () => {
  expect(heldByGroom([{ body: groomed() }, { body: held }, { body: 'later chat' }])).toEqual(['A-3', 'A-4']);
});
