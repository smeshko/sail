// The session keeper and the shape a kept session is matched by.
import { expect, test } from 'bun:test';
import { addUsage, createSessionKeeper, type KeptSession, sessionShape } from '../../src/engine/sessions';
import type { Harness } from '../../src/ports/harness';

const input = {
  harness: 'claude-code',
  model: 'sonnet',
  effort: 'high' as const,
  permissions: { read: ['**'], write: [], commands: [] },
  conventions: 'be good',
  system: { text: 'role', mode: 'append' as const },
};

test('the shape is stable for the same input and changes with each part of it', () => {
  const base = sessionShape(input);
  expect(sessionShape({ ...input })).toBe(base);
  const changed = [
    { ...input, harness: 'pi' },
    { ...input, model: 'opus' },
    { ...input, effort: 'low' as const },
    { ...input, permissions: { ...input.permissions, commands: ['ls'] } },
    { ...input, conventions: 'be bad' },
    { ...input, system: { text: 'role', mode: 'replace' as const } },
    { ...input, system: undefined },
  ].map(sessionShape);
  expect(new Set([base, ...changed]).size).toBe(8);
});

test('the keeper keeps, finds, drops and lists sessions by call key', () => {
  const keeper = createSessionKeeper();
  const session: KeptSession = {
    sessionId: 's1',
    shape: 'x',
    spent: { costUsd: 1 },
    harness: { name: 'h' } as Harness,
    cwd: '/w',
  };
  expect(keeper.kept('work#1')).toBeUndefined();
  keeper.keep('work#1', session);
  keeper.keep('work#2', { ...session, sessionId: 's2' });
  expect(keeper.kept('work#1')?.sessionId).toBe('s1');
  keeper.drop('work#1');
  expect(keeper.all().map(([key, kept]) => [key, kept.sessionId])).toEqual([['work#2', 's2']]);
});

test('addUsage sums cost and the token counts either side reports', () => {
  expect(addUsage({ costUsd: 0.5, cacheWriteTokens: 9000 }, { costUsd: 0.05, cacheReadTokens: 9000 })).toEqual({
    costUsd: 0.55,
    cacheWriteTokens: 9000,
    cacheReadTokens: 9000,
  });
});
