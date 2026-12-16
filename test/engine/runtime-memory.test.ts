// A fake run of a workflow whose agent step names a memory (ADW-610): result.json and prompt:rendered record the entries
// loaded, prompt.md lists them, and a memory file that is missing ends the call before any session.
import { expect, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_FAILED, EXIT_OK } from '../../src/cli/exit-codes';
import { validateRunDir } from '../../src/engine/schemas';
import { readEvents } from '../../src/events/consumers/ndjson';
import { copyFixture, edit } from '../helpers/fixture';
import { runCaptured } from '../helpers/run-captured';
import { withTempRepo } from '../helpers/temp-repo';

const SPEC = 'workflows/ticket-to-pr/stages/spec';

const MEMORY = `entries:
  - id: shout-flag
    memory: Upper-casing is a flag, never a new command.
    source: ADW-1
    when: { keywords: [SHOUT] }
  - id: zebra
    memory: Never mention zebras.
    source: ADW-2
    when: { keywords: [zebra] }
`;

/** The fixture with `spec` on the memory `review`, written when `text` is given; returns the `.sail/`. */
function withMemory(repoDir: string, text?: string): string {
  const sail = copyFixture(repoDir);
  edit(sail, `${SPEC}/stage.ts`, "model: 'deep',", "model: 'deep', memory: 'review',");
  if (text !== undefined) {
    mkdirSync(join(sail, 'memory'), { recursive: true });
    writeFileSync(join(sail, 'memory', 'review.yaml'), text);
  }
  return sail;
}

function runDirOf(repoDir: string): string {
  const runs = join(repoDir, '.sail-runs');
  const [id = ''] = readdirSync(runs).filter((name) => name !== 'fake');
  return join(runs, id);
}

test('a fake run loads the entries whose keyword the brief holds, and records them in result.json, prompt:rendered, prompt.md and run.json', async () => {
  await withTempRepo(async (repo) => {
    withMemory(repo.dir, MEMORY);
    const run = await runCaptured(['FAKE-1'], repo.dir);
    expect([run.code, run.stderr]).toEqual([EXIT_OK, '']);
    const dir = runDirOf(repo.dir);
    expect(validateRunDir(dir).issues).toEqual([]);
    const memory = { name: 'review', path: '.sail/memory/review.yaml', loaded: ['shout-flag'] };
    const rendered = readEvents(dir).find((event) => event.type === 'prompt:rendered' && event.key === 'spec#1');
    expect(rendered && 'memory' in rendered && rendered.memory).toEqual(memory);
    const specDir = join(dir, '01-spec', 'call-1');
    expect(JSON.parse(readFileSync(join(specDir, 'result.json'), 'utf8')).prompt.memory).toEqual(memory);
    const prompt = readFileSync(specDir + '/prompt.md', 'utf8');
    expect(prompt.split('\n')).toContain('## Memory');
    expect(prompt.split('\n')).toContain(
      '- **shout-flag** (source: ADW-1): Upper-casing is a flag, never a new command.',
    );
    expect(prompt).not.toContain('zebra');
    expect(JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')).stages.spec.memory).toBe('review');
  });
}, 90_000);

test('a fake run whose memory file is missing fails with stage_error, the call ends error not_started, and no session starts for it', async () => {
  await withTempRepo(async (repo) => {
    withMemory(repo.dir);
    const run = await runCaptured(['FAKE-1'], repo.dir);
    expect(run.code).toBe(EXIT_FAILED);
    const dir = runDirOf(repo.dir);
    const events = readEvents(dir);
    expect(events.find((event) => event.type === 'stage:end' && event.key === 'spec#1')).toMatchObject({
      outcome: 'error',
    });
    const result = JSON.parse(readFileSync(join(dir, '01-spec', 'call-1', 'result.json'), 'utf8'));
    expect(result.errors).toEqual([
      { reason: 'not_started', message: expect.stringContaining('.sail/memory/review.yaml') },
    ]);
    expect(events.some((event) => event.type === 'harness:session_start' && event.key === 'spec#1')).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')).stopReason).toBe('stage_error');
  });
}, 90_000);
