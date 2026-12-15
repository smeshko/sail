import { describe, expect, test } from 'bun:test';
import { offeredTools, offersShell, offersWrites } from '../../../src/engine/permissions';

const base = { read: ['**'], write: [] as string[], commands: [] as string[] };

describe('offeredTools', () => {
  test('a step that only reads is offered read', () => {
    expect(offeredTools(base)).toEqual(['read']);
  });
  test('a write glob adds write and edit', () => {
    expect(offeredTools({ ...base, write: ['$STAGE_OUT/**'] })).toEqual(['read', 'write', 'edit']);
  });
  test('a command adds execute', () => {
    expect(offeredTools({ ...base, commands: ['*'] })).toEqual(['read', 'execute']);
  });
  test('writes, commands and listed tools come in that order', () => {
    expect(offeredTools({ ...base, write: ['**'], commands: ['*'], tools: ['WebFetch', 'linear:*'] })).toEqual([
      'read',
      'write',
      'edit',
      'execute',
      'WebFetch',
      'linear:*',
    ]);
  });
  test('a listed name equal to a kind is not repeated', () => {
    expect(offeredTools({ ...base, write: ['**'], tools: ['write', 'WebFetch'] })).toEqual([
      'read',
      'write',
      'edit',
      'WebFetch',
    ]);
  });
});

describe('predicates', () => {
  test('offersWrites and offersShell follow the lists', () => {
    expect(offersWrites(base)).toBe(false);
    expect(offersShell(base)).toBe(false);
    expect(offersWrites({ ...base, write: ['a'] })).toBe(true);
    expect(offersShell({ ...base, commands: ['a'] })).toBe(true);
  });
});
