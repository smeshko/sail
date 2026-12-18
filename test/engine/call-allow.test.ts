// A call's `allow` option (ADW-700), through a run on the fake harness: the call's agent step runs with those commands
// taken out of its deny list, as `!` patterns its `stage:start` records, for that call only; the roster keeps the
// stage's own permissions, and a stage with no agent step refuses it.
import { expect, test } from 'bun:test';
import { cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK } from '../../src/cli/exit-codes';
import { decideCommand } from '../../src/engine/permissions/commands';
import { allowing } from '../../src/engine/replay';
import { readEvents } from '../../src/events/consumers/ndjson';
import { agent, script, stage, z } from '../../src/sdk';
import type { Permissions } from '../../src/sdk/steps';
import { makeLayout } from '../helpers/permissions';
import { dropReview, dropSweep } from '../helpers/review-fixture';
import { runCaptured } from '../helpers/run-captured';
import { withTempRepo } from '../helpers/temp-repo';

const fixture = join(import.meta.dir, '..', 'fixtures', 'repo', '.sail');

/** The spec stage's permissions in the copy: any command but npm's. */
const OWN = "permissions: { read: ['**'], write: ['$STAGE_OUT/**'], commands: ['*'], deny: ['npm *'] },";

/** A copy of the fixture's `.sail/` in `repoDir`, whose `ticket-to-pr` workflow is `body` and whose spec denies npm. */
function copyWith(repoDir: string, body: string): void {
  const sail = join(repoDir, '.sail');
  cpSync(fixture, sail, { recursive: true });
  dropReview(sail);
  dropSweep(sail);
  const spec = join(sail, 'workflows', 'ticket-to-pr', 'stages', 'spec', 'stage.ts');
  const text = readFileSync(spec, 'utf8');
  const declared = "permissions: { read: ['**'], write: ['$STAGE_OUT/**'], commands: ['git log *', 'git diff *'] },";
  expect(text).toContain(declared);
  writeFileSync(spec, text.replace(declared, OWN));
  writeFileSync(
    join(sail, 'workflows', 'ticket-to-pr', 'workflow.ts'),
    `import { workflow } from 'sail';
import { ticket } from 'sail/intakes';
import { tests } from '../../stages/tests/stage';
import { spec } from './stages/spec/stage';

export default workflow('ticket-to-pr', { intake: ticket, version: 1 }, async (run) => {
${body}
});
`,
  );
}

const runDirOf = (repoDir: string): string => {
  const [id = ''] = readdirSync(join(repoDir, '.sail-runs')).filter((name) => name.startsWith('FAKE-1'));
  return join(repoDir, '.sail-runs', id);
};

/** The permissions each `spec` call started under, in call order. */
const startedUnder = (runDir: string): Permissions[] =>
  readEvents(runDir)
    .filter((event) => event.type === 'stage:start' && event.stage === 'spec')
    .map((event) => (event as { permissions: Permissions }).permissions);

/** Each command's verdict under `permissions`: 'allow', or the reason it is denied. */
function verdicts(permissions: Permissions, commands: readonly string[]): string[] {
  const layout = makeLayout();
  try {
    return commands.map((command) => {
      const decision = decideCommand(command, permissions, layout.ctx);
      return decision.allow ? 'allow' : decision.reason;
    });
  } finally {
    layout.remove();
  }
}

test("a call's allow takes its commands out of the agent step's deny list for that call only, and the roster keeps the stage's own", async () => {
  await withTempRepo(async (repo) => {
    copyWith(
      repo.dir,
      `  const brief = run.intake.files['brief.md'];
  const first = await run.stage(spec, { brief }, { allow: ['npm test *'] });
  if (first.outcome === 'blocked') return run.fail('first blocked');
  const second = await run.stage(spec, { brief });
  if (second.outcome === 'blocked') return run.fail('second blocked');
  return { ok: true };`,
    );
    const { code, stdout, stderr } = await runCaptured(['FAKE-1'], repo.dir);
    expect({ code, stderr, ok: stdout.includes('completed') }).toEqual({ code: EXIT_OK, stderr: '', ok: true });
    const runDir = runDirOf(repo.dir);
    const [first, second] = startedUnder(runDir);
    expect(first?.deny).toEqual(['npm *', '!npm test *']);
    expect(second?.deny).toEqual(['npm *']);
    const commands = ['npm test -- a.test.js', 'npm install left-pad'];
    const denied = (command: string) => `\`${command}\` is among the step's denied commands`;
    expect(verdicts(first as Permissions, commands)).toEqual(['allow', denied('npm install left-pad')]);
    expect(verdicts(second as Permissions, commands)).toEqual([
      denied('npm test -- a.test.js'),
      denied('npm install left-pad'),
    ]);
    const header = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
    expect(header.stages.spec.permissions.deny).toEqual(['npm *']);
  });
});

test('a script-only stage given allow fails the run workflow_failed, naming the call', async () => {
  await withTempRepo(async (repo) => {
    copyWith(
      repo.dir,
      `  await run.stage(tests, {}, { allow: ['npm test *'] });
  return { ok: true };`,
    );
    const { code, stdout, stderr } = await runCaptured(['FAKE-1'], repo.dir);
    expect(code).not.toBe(EXIT_OK);
    const text = stdout + stderr;
    expect(text).toContain('workflow_failed');
    expect(text).toContain("tests#1 can't run: allow applies only to a stage with an agent step");
  });
});

test('allowing() widens only the agent steps of a stage: its script steps and its other fields are the same objects', () => {
  const output = z.object({ ok: z.boolean() });
  const check = script('check', { run: './check.sh', output });
  const write = agent('write', {
    prompt: './prompt.md',
    output,
    permissions: { read: ['**'], write: ['**'], commands: ['*'] },
    budget: { maxTurns: 1, maxUsd: 1, maxMinutes: 1 },
  });
  const both = stage('both', { steps: [check, write], output });
  const widened = allowing(both, ['npm test *']);
  if (widened.kind !== 'stage') throw new Error('not a stage');
  const [first, second] = widened.steps;
  expect(first).toBe(check);
  expect(second?.kind === 'agent' ? second.permissions : undefined).toEqual({
    read: ['**'],
    write: ['**'],
    commands: ['*'],
    deny: ['!npm test *'],
  });
  expect(write.permissions.deny).toBeUndefined();
  expect(widened.output).toBe(both.output);
  expect(allowing(check, ['npm test *'])).toBe(check);
});
