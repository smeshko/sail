// The machine-wide usage-limit hold store and the harness key, which live in the engine.
import { afterEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectConfig } from '../../src/engine/config';
import {
  activeHolds,
  harnessKey,
  holdsDir,
  readHold,
  releasedAt,
  releasedLine,
  releaseHold,
  USAGE_LIMIT_BACKOFF_MS,
  writeHold,
} from '../../src/engine/holds';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempHome = () => {
  const dir = mkdtempSync(join(tmpdir(), 'sail-holds-'));
  dirs.push(dir);
  return dir;
};

const hold = {
  until: '2026-11-05T12:00:00.000Z',
  reason: 'spec#1 hit the usage limit',
  runId: 'run-a',
  repository: 'alpha',
};
const NOW = new Date('2026-11-05T10:00:00.000Z');

test('a hold written under the machine dir reads back with the time it was written', () => {
  const home = tempHome();
  writeHold(home, 'pi:openai-codex', hold, NOW);
  expect(readdirSync(holdsDir(home))).toEqual(['pi%3Aopenai-codex.json']);
  expect(readHold(home, 'pi:openai-codex')).toEqual({ ...hold, at: NOW.toISOString() });
  expect(readHold(home, 'claude-code')).toBeUndefined();
});

test('a write keeps the later until', () => {
  const home = tempHome();
  writeHold(home, 'claude-code', hold, NOW);
  writeHold(home, 'claude-code', { ...hold, until: '2026-11-05T11:00:00.000Z', runId: 'run-b' }, NOW);
  expect(readHold(home, 'claude-code')?.runId).toBe('run-a');
  writeHold(home, 'claude-code', { ...hold, until: '2026-11-05T13:00:00.000Z', runId: 'run-c' }, NOW);
  expect(readHold(home, 'claude-code')).toMatchObject({ until: '2026-11-05T13:00:00.000Z', runId: 'run-c' });
});

test('activeHolds lists the holds on the keys asked that last past now, and ignores an expired one', () => {
  const home = tempHome();
  writeHold(home, 'claude-code', hold, NOW);
  writeHold(home, 'fake', { ...hold, until: '2026-11-05T09:00:00.000Z' }, NOW);
  writeHold(home, 'pi:openai-codex', hold, NOW);
  const active = activeHolds(home, ['claude-code', 'fake', 'other'], NOW);
  expect(active.map((each) => each.key)).toEqual(['claude-code']);
  expect(active[0]?.hold.runId).toBe('run-a');
});

test('an unreadable hold file counts as absent', () => {
  const home = tempHome();
  writeHold(home, 'fake', hold, NOW);
  writeFileSync(join(holdsDir(home), 'fake.json'), '{not json');
  expect(readHold(home, 'fake')).toBeUndefined();
  expect(activeHolds(home, ['fake'], NOW)).toEqual([]);
});

test('releaseHold removes the hold, records the release, and answers whether a hold was there', () => {
  const home = tempHome();
  writeHold(home, 'claude-code', hold, NOW);
  expect(releasedAt(home, 'claude-code')).toBeUndefined();
  expect(releaseHold(home, 'claude-code', NOW)).toBe(true);
  expect(existsSync(join(holdsDir(home), 'claude-code.json'))).toBe(false);
  expect(releasedAt(home, 'claude-code')).toBe(NOW.getTime());
  const later = new Date('2026-11-05T10:30:00.000Z');
  expect(releaseHold(home, 'claude-code', later)).toBe(false);
  expect(releasedAt(home, 'claude-code')).toBe(later.getTime());
});

test('a hold read before the key was last released is not written back (review R4)', () => {
  const home = tempHome();
  releaseHold(home, 'claude-code', NOW);
  writeHold(home, 'claude-code', hold, NOW, NOW.getTime() - 60_000);
  expect(readHold(home, 'claude-code')).toBeUndefined();
  writeHold(home, 'claude-code', hold, NOW, NOW.getTime() + 60_000);
  expect(readHold(home, 'claude-code')?.runId).toBe('run-a');
});

test('releasedLine says a hold was released, or that none was there and the held runs resume on the next tick', () => {
  expect(releasedLine('claude-code', true)).toBe('released the usage-limit hold on claude-code');
  expect(releasedLine('pi:openai-codex', false)).toBe(
    'no usage-limit hold on pi:openai-codex; its held runs resume on the next tick',
  );
});

const adapters = {
  ticketSource: { use: 'fake' },
  codeHost: { use: 'fake' },
  harness: { use: 'claude-code' },
  workspace: { use: 'fake' },
  harnesses: { codex: { use: 'pi' }, plain: { use: 'fake' }, second: { use: 'fake', account: 'second' } },
} as ProjectConfig['adapters'];

test('harnessKey is the adapter, with the provider of a pi model and the account of a fake harness', () => {
  expect(harnessKey(adapters, undefined, 'claude-opus-5-5')).toBe('claude-code');
  expect(harnessKey(adapters, 'codex', 'openai-codex/gpt-5')).toBe('pi:openai-codex');
  expect(harnessKey(adapters, 'codex', 'gpt-5')).toBe('pi');
  expect(harnessKey(adapters, 'plain', 'm')).toBe('fake');
  expect(harnessKey(adapters, 'second', 'm')).toBe('fake:second');
  expect(harnessKey(adapters, 'undefined-harness', 'm')).toBe('claude-code');
});

test('the usage-limit back-off is fifteen minutes', () => {
  expect(USAGE_LIMIT_BACKOFF_MS).toBe(15 * 60_000);
});
