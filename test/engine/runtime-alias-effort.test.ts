// A fake run whose model aliases set an effort (ADW-600): a step with none of its own runs at its alias's, a step's own
// effort wins, and a stage on an alias with none carries no effort. run.json freezes the effort the step runs at.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK } from '../../src/cli/exit-codes';
import { validateRunDir } from '../../src/engine/schemas';
import { readEvents } from '../../src/events/consumers/ndjson';
import { copyFixture, edit } from '../helpers/fixture';
import { runCaptured } from '../helpers/run-captured';
import { withTempRepo } from '../helpers/temp-repo';

test("a step with no effort runs at its alias's, a step with its own keeps it, and a stage on an alias with none carries none", async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    edit(sail, 'project.yaml', 'deep: claude-opus-5-5', 'deep: { model: claude-opus-5-5, effort: high }');
    edit(sail, 'workflows/ticket-to-pr/stages/self-review/stage.ts', "model: 'deep',", "model: 'deep', effort: 'low',");
    const run = await runCaptured(['FAKE-1'], repo.dir);
    expect([run.code, run.stderr]).toEqual([EXIT_OK, '']);
    const runs = join(repo.dir, '.sail-runs');
    const [id = ''] = readdirSync(runs).filter((name) => name !== 'fake');
    const dir = join(runs, id);
    expect(validateRunDir(dir).issues).toEqual([]);
    const starts = readEvents(dir).filter((event) => event.type === 'stage:start' || event.type === 'step:start');
    const efforts = starts.map((event) => [event.key, 'effort' in event ? event.effort : undefined]);
    expect(efforts.filter(([key]) => key === 'spec#1' || key === 'self-review#1')).toEqual([
      ['spec#1', 'high'],
      ['self-review#1', 'low'],
    ]);
    expect(efforts.filter(([, effort]) => effort).length).toBe(2);
    const header = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    expect(header.stages.spec.effort).toBe('high');
    expect(header.stages['self-review'].effort).toBe('low');
    expect(header.stages.implement).not.toHaveProperty('effort');
  });
}, 90_000);
