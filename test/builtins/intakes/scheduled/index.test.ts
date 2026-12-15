// The built-in `scheduled` intake's body: it leaves `tick.json` and returns the tick as the input.
import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IntakeContext } from '../../../../src/builtins/intakes/index';
import { scheduledIntake } from '../../../../src/builtins/intakes/scheduled/index';

const contextOn = (source: unknown, out: string): IntakeContext =>
  ({ source, out, runId: 'tick-sweep-1', record: () => {}, claimedEarlier: false }) as unknown as IntakeContext;

test('the scheduled intake writes tick.json with a title and returns the workflow and its due time', async () => {
  const out = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'scheduled-'));
  const source = { kind: 'tick', workflow: 'sweep', dueAt: '2026-01-01T00:00:00.000Z', via: 'cli', forced: [] };
  const input = await scheduledIntake(contextOn(source, out));
  expect(input).toEqual({ workflow: 'sweep', dueAt: '2026-01-01T00:00:00.000Z' });
  expect(JSON.parse(readFileSync(join(out, 'tick.json'), 'utf8'))).toEqual({
    workflow: 'sweep',
    dueAt: '2026-01-01T00:00:00.000Z',
    title: 'sweep tick 2026-01-01T00:00:00.000Z',
  });
});

test('the scheduled intake refuses a source that is no tick', async () => {
  const source = { kind: 'ticket', ticketKey: 'FAKE-1', via: 'cli', forced: [] };
  await expect(scheduledIntake(contextOn(source, tmpdir()))).rejects.toThrow('the scheduled intake reads a tick');
});
