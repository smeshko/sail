// A fake run of a workflow whose agent steps name a system file (ADW-597): prompt:rendered and result.json record the
// file, prompt.md holds its text, and a file that is missing ends the call before any session.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_FAILED, EXIT_OK } from '../../src/cli/exit-codes';
import { validateRunDir } from '../../src/engine/schemas';
import { readEvents } from '../../src/events/consumers/ndjson';
import { copyFixture, edit } from '../helpers/fixture';
import { runCaptured } from '../helpers/run-captured';
import { withTempRepo } from '../helpers/temp-repo';

const SPEC = 'workflows/ticket-to-pr/stages/spec';

/** The fixture with `spec` on a replace system file and `implement` on one with no mode; returns the `.sail/`. */
function withSystemFiles(repoDir: string): string {
  const sail = copyFixture(repoDir);
  edit(sail, `${SPEC}/stage.ts`, "model: 'deep',", "model: 'deep', system: './system.md', systemMode: 'replace',");
  writeFileSync(join(sail, SPEC, 'system.md'), 'You are the spec writer.\n');
  edit(sail, 'stages/implement/stage.ts', "prompt: './prompt.md',", "prompt: './prompt.md', system: './system.md',");
  writeFileSync(join(sail, 'stages', 'implement', 'system.md'), 'You are the builder.\n');
  return sail;
}

function runDirOf(repoDir: string): string {
  const runs = join(repoDir, '.sail-runs');
  const [id = ''] = readdirSync(runs).filter((name) => name !== 'fake');
  return join(runs, id);
}

test('a fake run records each system file on prompt:rendered, result.json and run.json, and prompt.md holds its text', async () => {
  await withTempRepo(async (repo) => {
    withSystemFiles(repo.dir);
    const run = await runCaptured(['FAKE-1'], repo.dir);
    expect([run.code, run.stderr]).toEqual([EXIT_OK, '']);
    const dir = runDirOf(repo.dir);
    expect(validateRunDir(dir).issues).toEqual([]);
    const rendered = readEvents(dir).filter((event) => event.type === 'prompt:rendered');
    const systems = rendered.map((event) => [event.key, 'system' in event ? event.system : undefined]);
    expect(systems.filter(([, system]) => system)).toEqual([
      ['spec#1', { path: '.sail/workflows/ticket-to-pr/stages/spec/system.md', mode: 'replace' }],
      ...systems
        .filter(([key]) => String(key).startsWith('implement#'))
        .map(([key]) => [key, { path: '.sail/stages/implement/system.md', mode: 'append' as const }]),
    ]);
    expect(systems.filter(([key]) => String(key).startsWith('implement#')).length).toBeGreaterThan(0);
    expect(systems.length).toBeGreaterThan(2);
    const specDir = join(dir, '01-spec', 'call-1');
    const result = JSON.parse(readFileSync(join(specDir, 'result.json'), 'utf8'));
    expect(result.prompt.system).toEqual({
      path: '.sail/workflows/ticket-to-pr/stages/spec/system.md',
      mode: 'replace',
    });
    expect(readFileSync(join(specDir, 'prompt.md'), 'utf8')).toStartWith(
      '## System prompt (replace)\n\nYou are the spec writer.\n',
    );
    const header = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    expect(header.stages.spec.system).toEqual({ path: './system.md', mode: 'replace' });
    expect(header.stages.implement.system).toEqual({ path: './system.md', mode: 'append' });
  });
}, 90_000);

test('a fake run whose system file is missing fails with stage_error, the call ends error not_started, and no session starts for it', async () => {
  await withTempRepo(async (repo) => {
    const sail = withSystemFiles(repo.dir);
    rmSync(join(sail, SPEC, 'system.md'));
    const run = await runCaptured(['FAKE-1'], repo.dir);
    expect(run.code).toBe(EXIT_FAILED);
    const dir = runDirOf(repo.dir);
    const events = readEvents(dir);
    const end = events.find((event) => event.type === 'stage:end' && event.key === 'spec#1');
    expect(end).toMatchObject({ outcome: 'error' });
    const result = JSON.parse(readFileSync(join(dir, '01-spec', 'call-1', 'result.json'), 'utf8'));
    expect(result.errors).toEqual([{ reason: 'not_started', message: expect.stringContaining('system.md') }]);
    expect(events.some((event) => event.type === 'harness:session_start' && event.key === 'spec#1')).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')).stopReason).toBe('stage_error');
  });
}, 90_000);
