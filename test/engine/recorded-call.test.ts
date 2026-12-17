// recordedCalls(): a stage's recorded calls of a run read for a comparison, on the fixture repository's source run.
import { afterAll, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindingProblems } from '../../src/engine/bindings';
import { recordedCalls, suppliedFrom } from '../../src/engine/recorded-call';
import { readRunHeader } from '../../src/engine/run-header';
import { file, script, value, z } from '../../src/sdk/index';
import { fakeAdapters } from '../helpers/adapters';
import { sharedSource } from '../helpers/seeded';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const source = sharedSource();
afterAll(() => source.release());

/** The source run copied into a repository of its own, with the fake workspace adapter of that repository. */
async function inRepo<T>(
  body: (ctx: {
    repo: TempRepo;
    runDir: string;
    workspace: Awaited<ReturnType<typeof fakeAdapters>>['ports']['workspace'];
  }) => Promise<T>,
): Promise<T> {
  return withTempRepo(async (repo) => {
    const from = await source.copyInto(repo.dir);
    // The source run's own commits (implement's) are dated by the test's fixed git clock: none counts here.
    Bun.spawnSync(['git', '-C', repo.dir, 'update-ref', '-d', `refs/sail/runs/${from.runId}`], { env: repo.env });
    const adapters = await fakeAdapters(repo.dir, repo.env);
    return body({ repo, runDir: from.dir, workspace: adapters.ports.workspace });
  });
}

/** Commits on top of the run's base at `date`, and keeps the commit at the run's ref. */
function commitAt(repo: TempRepo, runDir: string, date: string): string {
  const base = readRunHeader(runDir).repository?.baseSha ?? '';
  const git = (...args: string[]) => {
    const ran = Bun.spawnSync(['git', '-C', repo.dir, ...args], {
      env: { ...repo.env, GIT_COMMITTER_DATE: date, GIT_AUTHOR_DATE: date },
    });
    return ran.stdout.toString().trim();
  };
  const sha = git('commit-tree', `${base}^{tree}`, '-p', base, '-m', 'work');
  git('update-ref', `refs/sail/runs/${readRunHeader(runDir).runId}`, sha);
  return sha;
}

test("spec#1's brief is supplied as the recorded file, with its recorded outcome, output and cost", async () => {
  await inRepo(async ({ runDir, workspace }) => {
    const found = await recordedCalls({ runDir, stage: 'spec', last: 1, workspace });
    if ('refused' in found) throw new Error(found.refused);
    const [call] = found.calls;
    expect(found.calls).toHaveLength(1);
    expect(call?.key).toBe('spec#1');
    expect(call?.supplied.brief).toMatchObject({
      kind: 'file',
      path: join(runDir, '01-spec', 'call-1', 'in', 'brief.md'),
    });
    expect(call?.outcome).toBe('done');
    expect(call?.costUsd).toBeGreaterThan(0);
    expect((call?.output as { tasks: unknown[] } | undefined)?.tasks.length).toBeGreaterThan(0);
    expect(found.step.name).toBe('spec');
  });
}, 120_000);

test('a recorded call carries the conventions its prompt was given, and a run naming no package records none', async () => {
  await inRepo(async ({ runDir, workspace }) => {
    const resultFile = join(runDir, '01-spec', 'call-1', 'result.json');
    const result = JSON.parse(readFileSync(resultFile, 'utf8'));
    chmodSync(resultFile, 0o644);
    writeFileSync(resultFile, JSON.stringify({ ...result, prompt: { ...result.prompt, conventions: ['CALL.md'] } }));
    const found = await recordedCalls({ runDir, stage: 'spec', last: 1, workspace });
    if ('refused' in found) throw new Error(found.refused);
    expect(found.calls[0]?.conventions).toEqual(['CALL.md']);
    expect(found.workflowPackage).toBeUndefined();
  });
}, 120_000);

test('a value recorded as .json is supplied parsed, one recorded as .txt as its string, and attachments/ beside a file raises no problem', async () => {
  await inRepo(async ({ runDir, workspace }) => {
    const inDir = join(runDir, '02-implement', 'call-2', 'in');
    const json = await recordedCalls({ runDir, stage: 'implement', last: 1, workspace });
    if ('refused' in json) throw new Error(json.refused);
    const feedback = json.calls[0]?.supplied.feedback;
    expect(feedback?.kind).toBe('value');
    expect(feedback && 'value' in feedback && typeof feedback.value).toBe('object');
    // The same binding recorded as text.
    renameSync(join(inDir, 'feedback.json'), join(inDir, 'feedback.txt'));
    writeFileSync(join(inDir, 'feedback.txt'), 'plain words');
    const txt = await recordedCalls({ runDir, stage: 'implement', last: 1, workspace });
    if ('refused' in txt) throw new Error(txt.refused);
    expect(txt.calls[0]?.supplied.feedback).toMatchObject({ kind: 'value', value: 'plain words' });
    // An attachments folder beside the spec call's brief.
    const spec = join(runDir, '01-spec', 'call-1', 'in');
    mkdirSync(join(spec, 'attachments'));
    writeFileSync(join(spec, 'attachments', 'a.txt'), 'x');
    const withAttachments = await recordedCalls({ runDir, stage: 'spec', last: 1, workspace });
    if ('refused' in withAttachments) throw new Error(withAttachments.refused);
    expect(bindingProblems(withAttachments.step.consumes, withAttachments.calls[0]?.supplied ?? {})).toEqual([]);
  });
}, 120_000);

test('last 2 on a stage called twice returns calls 1 and 2, and last 3 is refused naming 2 calls', async () => {
  await inRepo(async ({ runDir, workspace }) => {
    const two = await recordedCalls({ runDir, stage: 'implement', last: 2, workspace });
    if ('refused' in two) throw new Error(two.refused);
    expect(two.calls.map((c) => c.call)).toEqual([1, 2]);
    const three = await recordedCalls({ runDir, stage: 'implement', last: 3, workspace });
    expect('refused' in three && three.refused).toContain('has 2 calls');
  });
}, 120_000);

test('a script stage, a multi-step stage and an unknown stage are each refused with their reason', async () => {
  await inRepo(async ({ runDir, workspace }) => {
    const refused = async (stage: string) => {
      const found = await recordedCalls({ runDir, stage, last: 1, workspace });
      return 'refused' in found ? found.refused : '';
    };
    expect(await refused('tests')).toContain('script stage');
    expect(await refused('publish')).toContain('multi-step');
    expect(await refused('nope')).toContain("no stage 'nope'");
  });
}, 120_000);

test('a call that started after a commit in the run is refused with the committed message, and a call before the commit is not', async () => {
  await inRepo(async ({ repo, runDir, workspace }) => {
    const sha = commitAt(repo, runDir, '2000-01-01T00:00:00Z');
    const refused = await recordedCalls({ runDir, stage: 'spec', last: 1, workspace });
    expect('refused' in refused && refused.refused).toContain('had committed to its workspace before this call');
    expect('refused' in refused && refused.refused).toContain(sha.slice(0, 7));
    expect('refused' in refused && refused.refused).toContain("a trial starts at the run's base");
    commitAt(repo, runDir, '2090-01-01T00:00:00Z');
    const fine = await recordedCalls({ runDir, stage: 'spec', last: 1, workspace });
    expect('refused' in fine ? fine.refused : '').toBe('');
  });
}, 120_000);

test('a call whose recorded gitDiff patch is not empty is refused, and an empty one is supplied as it is', async () => {
  await inRepo(async ({ runDir, workspace }) => {
    const stageFile = join(
      runDir,
      'definition',
      '.sail',
      'workflows',
      'ticket-to-pr',
      'stages',
      'self-review',
      'stage.ts',
    );
    chmodSync(stageFile, 0o644);
    writeFileSync(
      stageFile,
      readFileSync(stageFile, 'utf8')
        .replace('import { agent, file, z }', 'import { agent, file, gitDiff, z }')
        .replace("consumes: { spec: file('spec.md') }", "consumes: { spec: file('spec.md'), diff: gitDiff('HEAD') }"),
    );
    const inDir = join(runDir, '04-self-review', 'call-1', 'in');
    writeFileSync(join(inDir, 'diff.patch'), '');
    const empty = await recordedCalls({ runDir, stage: 'self-review', last: 1, workspace });
    if ('refused' in empty) throw new Error(empty.refused);
    expect(empty.calls[0]?.supplied.diff).toMatchObject({ kind: 'gitDiff', patch: '' });
    writeFileSync(join(inDir, 'diff.patch'), 'diff --git a/x b/x\n');
    const found = await recordedCalls({ runDir, stage: 'self-review', last: 1, workspace });
    expect('refused' in found && found.refused).toContain('its workspace had changed before the call');
  });
}, 120_000);

test('a commit in the same second as the call started, and a call whose start time cannot be read, are each refused', async () => {
  await inRepo(async ({ repo, runDir, workspace }) => {
    const resultFile = join(runDir, '01-spec', 'call-1', 'result.json');
    const result = JSON.parse(readFileSync(resultFile, 'utf8')) as Record<string, unknown>;
    chmodSync(resultFile, 0o644);
    // The commit at 10:00:00 (git's whole second), the call at 10:00:00.800.
    writeFileSync(resultFile, JSON.stringify({ ...result, startedAt: '2030-01-01T10:00:00.800Z' }));
    commitAt(repo, runDir, '2030-01-01T10:00:00Z');
    const same = await recordedCalls({ runDir, stage: 'spec', last: 1, workspace });
    expect('refused' in same && same.refused).toContain('had committed to its workspace before this call');
    // No commit before it, but no start time to say so.
    commitAt(repo, runDir, '2090-01-01T00:00:00Z');
    writeFileSync(resultFile, JSON.stringify({ ...result, startedAt: 'not a time' }));
    const unread = await recordedCalls({ runDir, stage: 'spec', last: 1, workspace });
    expect('refused' in unread && unread.refused).toContain('start time');
  });
}, 120_000);

test("a stage of a run that recorded a workflow package loads with its imports through the package's name, from the run's copy", async () => {
  await inRepo(async ({ runDir, workspace }) => {
    const name = `sail-ab-package-${process.pid}`;
    const copy = join(runDir, 'definition', '.sail-package');
    mkdirSync(copy, { recursive: true });
    writeFileSync(join(copy, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
    writeFileSync(join(copy, 'helper.ts'), "export const extra = 'from the package';\n");
    const header = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
    chmodSync(join(runDir, 'run.json'), 0o644);
    writeFileSync(join(runDir, 'run.json'), JSON.stringify({ ...header, workflowPackage: { name, version: '1.0.0' } }));
    const stage = join(runDir, 'definition', '.sail', 'workflows', 'ticket-to-pr', 'stages', 'spec', 'stage.ts');
    chmodSync(stage, 0o644);
    writeFileSync(stage, `import { extra } from '${name}/helper.ts';\nvoid extra;\n${readFileSync(stage, 'utf8')}`);
    const found = await recordedCalls({ runDir, stage: 'spec', last: 1, workspace });
    if ('refused' in found) throw new Error(found.refused);
    expect(found.step.name).toBe('spec');
    // What a trial's SAIL_PACKAGE names: the run's copy, as the run's own steps saw it.
    expect(found.workflowPackage).toBe(copy);
  });
}, 120_000);

test("suppliedFrom reads a script step's recorded in/: its file by name and its values from .json and .txt", () => {
  const dir = mkdtempSync(join(tmpdir(), 'supplied-'));
  writeFileSync(join(dir, 'note.txt'), 'hello');
  writeFileSync(join(dir, 'thresholds.json'), '{"leakYes":0.5}');
  writeFileSync(join(dir, 'since.txt'), 'abc');
  const step = script('gate', {
    run: './run.sh',
    consumes: {
      note: file('note.txt'),
      thresholds: value(z.object({ leakYes: z.number() })),
      since: value(z.string()),
      absent: value(z.string()),
    },
    output: z.object({}),
  });
  expect(suppliedFrom(step, dir)).toEqual({
    note: { kind: 'file', path: join(dir, 'note.txt'), from: join(dir, 'note.txt') },
    thresholds: { kind: 'value', value: { leakYes: 0.5 }, from: join(dir, 'thresholds.json') },
    since: { kind: 'value', value: 'abc', from: join(dir, 'since.txt') },
  });
});
