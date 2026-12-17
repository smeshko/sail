// A call's `conventions` option (ADW-690), through a run on the fake harness: it replaces the agent step's own list for
// that call only, and a stage with no agent step refuses it.
import { expect, test } from 'bun:test';
import { cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK } from '../../src/cli/exit-codes';
import { readEvents } from '../../src/events/consumers/ndjson';
import { dropReview, dropSweep } from '../helpers/review-fixture';
import { runCaptured } from '../helpers/run-captured';
import { withTempRepo } from '../helpers/temp-repo';

const fixture = join(import.meta.dir, '..', 'fixtures', 'repo', '.sail');

/** A copy of the fixture's `.sail/` in `repoDir`, whose `ticket-to-pr` workflow is `body`, and two convention files. */
function copyWith(repoDir: string, body: string, options = ''): string {
  const sail = join(repoDir, '.sail');
  cpSync(fixture, sail, { recursive: true });
  dropReview(sail);
  dropSweep(sail);
  const config = join(sail, 'project.yaml');
  writeFileSync(config, `${readFileSync(config, 'utf8')}conventions: [AGENTS.md, CONTEXT.md]\n`);
  writeFileSync(join(repoDir, 'AGENTS.md'), 'Indent with tabs.\n');
  writeFileSync(join(repoDir, 'CONTEXT.md'), '**Run**: one ticket through a workflow.\n');
  writeFileSync(
    join(sail, 'workflows', 'ticket-to-pr', 'workflow.ts'),
    `import { workflow } from 'sail';
import { ticket } from 'sail/intakes';
import { tests } from '../../stages/tests/stage';
import { spec } from './stages/spec/stage';

export default workflow('ticket-to-pr', { intake: ticket, version: 1${options} }, async (run) => {
${body}
});
`,
  );
  return sail;
}

const runDirOf = (repoDir: string): string => {
  const [id = ''] = readdirSync(join(repoDir, '.sail-runs')).filter((name) => name.startsWith('FAKE-1'));
  return join(repoDir, '.sail-runs', id);
};

const promptOf = (runDir: string, call: number): string =>
  readFileSync(join(runDir, '01-spec', `call-${call}`, 'prompt.md'), 'utf8');

test("a call's conventions replace the config's list for that call only: its prompt names the one file, a call without the option names both", async () => {
  await withTempRepo(async (repo) => {
    copyWith(
      repo.dir,
      `  const brief = run.intake.files['brief.md'];
  const first = await run.stage(spec, { brief }, { conventions: ['CONTEXT.md'] });
  if (first.outcome === 'blocked') return run.fail('first blocked');
  const second = await run.stage(spec, { brief });
  if (second.outcome === 'blocked') return run.fail('second blocked');
  return { ok: true };`,
    );
    const { code, stdout, stderr } = await runCaptured(['FAKE-1'], repo.dir);
    expect({ code, stderr, ok: stdout.includes('completed') }).toEqual({ code: EXIT_OK, stderr: '', ok: true });
    const runDir = runDirOf(repo.dir);
    const first = promptOf(runDir, 1);
    expect(first).toContain('## Repository conventions: CONTEXT.md');
    expect(first).not.toContain('AGENTS.md');
    const second = promptOf(runDir, 2);
    expect(second).toContain('## Repository conventions: AGENTS.md');
    expect(second).toContain('## Repository conventions: CONTEXT.md');
  });
});

test('a script-only stage given conventions fails the run workflow_failed, naming the call', async () => {
  await withTempRepo(async (repo) => {
    copyWith(
      repo.dir,
      `  const t = await run.stage(tests, {}, { conventions: ['AGENTS.md'] });
  if (t.outcome === 'failed') return run.fail('tests failed');
  const brief = run.intake.files['brief.md'];
  await run.stage(spec, { brief });
  return { ok: true };`,
    );
    const { code, stdout, stderr } = await runCaptured(['FAKE-1'], repo.dir);
    expect(code).not.toBe(EXIT_OK);
    const text = stdout + stderr;
    expect(text).toContain('workflow_failed');
    expect(text).toContain("tests#1 can't run: conventions apply only to a stage with an agent step");
  });
});

test("a workflow's declared convention, in no list of the config or a step, is copied into definition/ and read by the call naming it", async () => {
  await withTempRepo(async (repo) => {
    copyWith(
      repo.dir,
      `  const brief = run.intake.files['brief.md'];
  const first = await run.stage(spec, { brief }, { conventions: ['docs/STYLE.md'] });
  if (first.outcome === 'blocked') return run.fail('first blocked');
  return { ok: true };`,
      ", conventions: ['docs/STYLE.md']",
    );
    mkdirSync(join(repo.dir, 'docs'));
    writeFileSync(join(repo.dir, 'docs', 'STYLE.md'), 'Name things well.\n');
    const { code, stderr, stdout } = await runCaptured(['FAKE-1'], repo.dir);
    expect({ code, stderr, ok: stdout.includes('completed') }).toEqual({ code: EXIT_OK, stderr: '', ok: true });
    const runDir = runDirOf(repo.dir);
    const prompt = promptOf(runDir, 1);
    const header = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
    expect({
      copied: readFileSync(join(runDir, 'definition', 'docs', 'STYLE.md'), 'utf8'),
      section: prompt.includes('## Repository conventions: docs/STYLE.md'),
      agents: prompt.includes('AGENTS.md'),
      recorded: header.workflow.conventions,
    }).toEqual({ copied: 'Name things well.\n', section: true, agents: false, recorded: ['docs/STYLE.md'] });
    const start = readEvents(runDir).find((event) => event.type === 'run:start') as
      | { workflow: { conventions?: string[] } }
      | undefined;
    expect(start?.workflow.conventions).toEqual(['docs/STYLE.md']);
  });
});

const UNDECLARED_BODY = `  await run.stage(tests, {});
  const brief = run.intake.files['brief.md'];
  await run.stage(spec, { brief }, { conventions: ['docs/STYLE.md'] });
  return { ok: true };`;
const UNDECLARED = "convention docs/STYLE.md is not one the run was given: declare it in the workflow's conventions";

/** The event types of the run in `runDir`, with the key each names. */
const eventsOf = (runDir: string): { type: string; key?: string }[] =>
  readFileSync(join(runDir, 'events.ndjson'), 'utf8')
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => JSON.parse(line));

function writeStyle(repoDir: string): void {
  mkdirSync(join(repoDir, 'docs'));
  writeFileSync(join(repoDir, 'docs', 'STYLE.md'), 'Name things well.\n');
}

test('a call naming a convention the workflow never declared fails the run at that call, with the earlier call journaled and no session for it', async () => {
  await withTempRepo(async (repo) => {
    copyWith(repo.dir, UNDECLARED_BODY);
    writeStyle(repo.dir);
    const { code, stdout, stderr } = await runCaptured(['FAKE-1'], repo.dir);
    expect(code).not.toBe(EXIT_OK);
    const text = stdout + stderr;
    expect(text).toContain('workflow_failed');
    expect(text).toContain(`spec#1 can't run: ${UNDECLARED}`);
    const events = eventsOf(runDirOf(repo.dir));
    expect({
      journaled: events.some((event) => event.type === 'journal:append' && event.key === 'tests#1'),
      session: events.some((event) => event.type === 'harness:session_start' && event.key === 'spec#1'),
    }).toEqual({ journaled: true, session: false });
  });
});

test('a resume of a run stopped before such a call fails the same way at that call', async () => {
  await withTempRepo(async (repo) => {
    copyWith(repo.dir, UNDECLARED_BODY);
    writeStyle(repo.dir);
    const first = await runCaptured(['FAKE-1', '--until', 'tests'], repo.dir);
    expect(first.stdout + first.stderr).toContain('until');
    const runId = runDirOf(repo.dir).split('/').pop() ?? '';
    const resumed = await runCaptured(['resume', runId], repo.dir);
    expect(resumed.code).not.toBe(EXIT_OK);
    const text = resumed.stdout + resumed.stderr;
    expect(text).toContain('workflow_failed');
    expect(text).toContain(`spec#1 can't run: ${UNDECLARED}`);
  });
});

test("a call naming a path its step's own list holds still runs, though the workflow declares nothing", async () => {
  await withTempRepo(async (repo) => {
    const sail = copyWith(
      repo.dir,
      `  const brief = run.intake.files['brief.md'];
  await run.stage(spec, { brief }, { conventions: ['docs/OWN.md'] });
  return { ok: true };`,
    );
    const stage = join(sail, 'workflows', 'ticket-to-pr', 'stages', 'spec', 'stage.ts');
    writeFileSync(
      stage,
      readFileSync(stage, 'utf8').replace("model: 'deep',", "model: 'deep', conventions: ['docs/OWN.md'],"),
    );
    mkdirSync(join(repo.dir, 'docs'));
    writeFileSync(join(repo.dir, 'docs', 'OWN.md'), 'Own file.\n');
    const { code, stderr, stdout } = await runCaptured(['FAKE-1'], repo.dir);
    expect({ code, stderr, ok: stdout.includes('completed') }).toEqual({ code: EXIT_OK, stderr: '', ok: true });
    expect(promptOf(runDirOf(repo.dir), 1)).toContain('## Repository conventions: docs/OWN.md');
  });
});
