// A run from a tick: a scheduled workflow's run opens with no ticket, records the tick in its header, `run:start` and
// summary, leaves `tick.json` from the built-in intake, and a resume of one stopped by `until` completes it.
import { expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readStatus } from '../../src/engine/run-dir';
import { readRunHeader } from '../../src/engine/run-header';
import { type RunEnd, resumeWorkflow, runWorkflow } from '../../src/engine/runtime';
import { validateRunDir } from '../../src/engine/schemas';
import { readEvents } from '../../src/events/consumers/ndjson';
import { fakeAdapters } from '../helpers/adapters';
import { writeStub } from '../helpers/stub-workflow';
import { withTempRepo } from '../helpers/temp-repo';
import { writeScheduled } from '../helpers/watched';

const DUE = '2026-09-27T08:30:00.000Z';

async function tickRun(cwd: string, until?: string): Promise<RunEnd> {
  const end = await runWorkflow({
    cwd,
    adapters: await fakeAdapters(cwd),
    workflow: 'sweep',
    tick: { dueAt: DUE },
    ...(until === undefined ? {} : { until }),
  });
  if ('refused' in end) throw new Error(`refused: ${end.refused}`);
  return end;
}

test('a tick run completes: its header, run:start and summary carry the tick, and the intake leaves tick.json', async () => {
  await withTempRepo(async (repo) => {
    writeScheduled(writeStub(repo.dir), 'sweep');
    const end = await tickRun(repo.dir);
    expect(end).toMatchObject({ status: 'completed' });
    const source = { kind: 'tick' as const, workflow: 'sweep', dueAt: DUE, via: 'cli' as const, forced: [] as never[] };
    expect(readRunHeader(end.dir).source).toEqual(source);
    const start = readEvents(end.dir).find((event) => event.type === 'run:start');
    expect(start).toMatchObject({ source });
    const summary = JSON.parse(readFileSync(join(end.dir, 'summary.json'), 'utf8'));
    expect(summary.source).toEqual({ kind: 'tick', workflow: 'sweep', dueAt: DUE, via: 'cli' });
    const tick = join(end.dir, '00-intake', 'call-1', 'out', 'tick.json');
    expect(existsSync(tick)).toBe(true);
    expect(JSON.parse(readFileSync(tick, 'utf8'))).toEqual({
      workflow: 'sweep',
      dueAt: DUE,
      title: `sweep tick ${DUE}`,
    });
    expect(validateRunDir(end.dir).issues).toEqual([]);
  });
});

test('a resume completes a tick run stopped by until, with the same tick', async () => {
  await withTempRepo(async (repo) => {
    writeScheduled(writeStub(repo.dir), 'sweep');
    const stopped = await tickRun(repo.dir, 'look');
    expect(stopped).toMatchObject({ status: 'suspended', stopReason: 'until' });
    const end = await resumeWorkflow({ cwd: repo.dir, adapters: await fakeAdapters(repo.dir), runId: stopped.runId });
    expect(end).toMatchObject({ runId: stopped.runId, status: 'completed' });
    expect(readStatus(stopped.dir)).toEqual({ status: 'completed' });
    expect(readRunHeader(stopped.dir).source).toMatchObject({ kind: 'tick', dueAt: DUE });
    expect(validateRunDir(stopped.dir).issues).toEqual([]);
  });
});
