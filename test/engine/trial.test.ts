// runTrial(): one recorded call run again under a side, on the fixture repository's source run and its fakes.
import { afterAll, expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Supplied } from '../../src/engine/bindings';
import type { AgentExecution } from '../../src/engine/call';
import { type ProjectConfig, readConfig } from '../../src/engine/config';
import { type RecordedStage, recordedCalls } from '../../src/engine/recorded-call';
import { redactor } from '../../src/engine/redact';
import { readRunHeader } from '../../src/engine/run-header';
import { newRunId } from '../../src/engine/run-id';
import { validateDocument } from '../../src/engine/schemas';
import { runTrial, type SideInput, sideExecution, type TrialRequest } from '../../src/engine/trial';
import { applyVariant, type Variant } from '../../src/engine/variant';
import { PortError } from '../../src/ports/errors';
import type { Harness } from '../../src/ports/harness';
import type { WorkspacePort } from '../../src/ports/workspace';
import { file, script, value, z } from '../../src/sdk/index';
import { fakeAdapters } from '../helpers/adapters';
import { sharedSource } from '../helpers/seeded';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const source = sharedSource();
afterAll(() => source.release());

interface World {
  repo: TempRepo;
  runDir: string;
  recorded: RecordedStage;
  workspace: WorkspacePort;
  harness: Harness;
  config: ProjectConfig;
  /** The efforts the harness was asked to run at. */
  efforts: (string | undefined)[];
  request(
    side: 'a' | 'b',
    variant?: Variant,
    promptFile?: string,
    side_?: Partial<SideInput>,
  ): TrialRequest & { agent: AgentExecution };
}

async function inWorld<T>(body: (world: World) => Promise<T>): Promise<T> {
  return withTempRepo(async (repo) => {
    const from = await source.copyInto(repo.dir);
    Bun.spawnSync(['git', '-C', repo.dir, 'update-ref', '-d', `refs/sail/runs/${from.runId}`], { env: repo.env });
    const adapters = await fakeAdapters(repo.dir, repo.env);
    const efforts: (string | undefined)[] = [];
    const inner = adapters.ports.harness;
    const harness: Harness = {
      ...inner,
      run: (request) => {
        efforts.push(request.effort);
        return inner.run(request);
      },
    };
    const workspace = adapters.ports.workspace;
    const found = await recordedCalls({ runDir: from.dir, stage: 'spec', last: 1, workspace });
    if ('refused' in found) throw new Error(found.refused);
    const sailDir = join(repo.dir, '.sail');
    const config = readConfig(sailDir);
    if ('issues' in config) throw new Error('config');
    const header = readRunHeader(from.dir);
    const request = (
      side: 'a' | 'b',
      variant: Variant = {},
      promptFile?: string,
      overrides: Partial<SideInput> = {},
    ): TrialRequest & { agent: AgentExecution } => {
      const call = found.calls[0];
      if (call === undefined) throw new Error('no call');
      const agent = sideExecution(
        'b' === side ? 'b' : 'a',
        { entry: header.stages.spec ?? {}, config, harness, named: {}, ...overrides },
        variant,
      );
      if ('refused' in agent) throw new Error(agent.refused);
      const runId = newRunId('ab');
      return {
        dir: join(from.dir, 'comparisons', 'x', 'trials', runId),
        runId,
        header,
        stageFile: found.stageFile,
        step: side === 'b' ? applyVariant(found.step, variant, promptFile) : found.step,
        call: call.call,
        stageIndex: call.stageIndex,
        supplied: call.supplied,
        agent,
        workspace,
        root: repo.dir,
        config: join(sailDir, 'project.yaml'),
        env: repo.env,
      };
    };
    return body({ repo, runDir: from.dir, recorded: found, workspace, harness, config, efforts, request });
  });
}

const refs = (repo: TempRepo) =>
  Bun.spawnSync(['git', '-C', repo.dir, 'for-each-ref', 'refs/sail/runs'], { env: repo.env }).stdout.toString();
const worktrees = (repo: TempRepo) =>
  Bun.spawnSync(['git', '-C', repo.dir, 'worktree', 'list'], { env: repo.env }).stdout.toString();

test("a trial of spec#1 ends done, its result.json validates and names the side's model, and its in/ matches the recorded one", async () => {
  await inWorld(async (world) => {
    const a = await runTrial(world.request('a'));
    const b = await runTrial(world.request('b', { model: 'default' }));
    expect(a.result.outcome).toBe('done');
    expect(b.result.outcome).toBe('done');
    const models = [a, b].map((t) => (t.result.harness as { model: string }).model);
    expect(models).toEqual(['claude-opus-5-5', 'claude-sonnet-5']);
    for (const t of [a, b]) {
      expect(
        validateDocument('sail.result.v1', JSON.parse(readFileSync(join(t.callDir ?? '', 'result.json'), 'utf8'))),
      ).toEqual([]);
      const mine = join(t.callDir ?? '', 'in');
      const theirs = world.recorded.calls[0]?.inDir ?? '';
      expect(readdirSync(mine).sort()).toEqual(readdirSync(theirs).sort());
      for (const name of readdirSync(theirs)) {
        expect(readFileSync(join(mine, name), 'utf8')).toBe(readFileSync(join(theirs, name), 'utf8'));
      }
    }
  });
}, 120_000);

test("side B's effort reaches the harness, and a variant prompt is the prompt the session was given", async () => {
  await inWorld(async (world) => {
    const promptFile = join(world.repo.dir, 'variant.md');
    writeFileSync(promptFile, 'A VARIANT PROMPT WORDING\n');
    await runTrial(world.request('a'));
    const b = await runTrial(world.request('b', { effort: 'low', prompt: promptFile }, promptFile));
    expect(world.efforts.at(-1)).toBe('low');
    expect(world.efforts[0]).not.toBe('low');
    expect(readFileSync(join(b.callDir ?? '', 'prompt.md'), 'utf8')).toContain('A VARIANT PROMPT WORDING');
  });
}, 120_000);

test("a side runs at the effort the run's roster froze for the stage, and a variant's effort overrides it on side B", async () => {
  await inWorld(async (world) => {
    const entry = { model: 'claude-opus-5-5', effort: 'high' as const };
    await runTrial(world.request('a', {}, undefined, { entry }));
    await runTrial(world.request('b', {}, undefined, { entry }));
    await runTrial(world.request('b', { effort: 'low' }, undefined, { entry }));
    expect(world.efforts).toEqual(['high', 'high', 'low']);
  });
}, 120_000);

test("a side is priced at its alias's price: A at the roster's frozen price, B at its variant alias's", async () => {
  await inWorld(async (world) => {
    const at = (n: number) => ({ input: n, output: n, cacheRead: n, cacheWrite: n });
    const entry = { model: 'claude-opus-5-5', price: at(1) };
    const config = {
      ...world.config,
      models: { ...world.config.models, default: { model: 'claude-sonnet-5', price: at(2) } },
    };
    const costOf = (t: { result: Record<string, unknown> }) => (t.result.usage as { costUsd: number }).costUsd;
    const a = await runTrial(world.request('a', {}, undefined, { entry }));
    const b = await runTrial(world.request('b', { model: 'default' }, undefined, { entry, config }));
    const unpriced = await runTrial(world.request('a'));
    // spec#1's 28,150 tokens at $1 and $2 per million; the fake's own figure is $0.3125.
    expect([costOf(a), costOf(b), costOf(unpriced)]).toEqual([0.02815, 0.0563, 0.3125]);
  });
}, 120_000);

test('after a trial no workspace, worktree or run ref is left, and the source run is untouched', async () => {
  await inWorld(async (world) => {
    const files = ['journal.ndjson', 'events.ndjson', 'summary.json'].map((f) => join(world.runDir, f));
    const before = files.map((f) => readFileSync(f, 'utf8'));
    const request = world.request('a');
    await runTrial(request);
    expect(existsSync(join(request.dir, 'workspace'))).toBe(false);
    expect(worktrees(world.repo)).not.toContain('comparisons');
    expect(refs(world.repo)).not.toContain(request.runId);
    expect(files.map((f) => readFileSync(f, 'utf8'))).toEqual(before);
  });
}, 120_000);

test('a trial whose session committed leaves no run ref and no worktree', async () => {
  await inWorld(async (world) => {
    const inner = world.harness;
    const committing: Harness = {
      ...inner,
      run: (request) => {
        Bun.spawnSync(['git', '-C', request.cwd, 'commit', '-q', '--allow-empty', '-m', 'from the session'], {
          env: world.repo.env,
        });
        return inner.run(request);
      },
    };
    const request = world.request('a');
    await runTrial({ ...request, agent: { ...request.agent, harness: committing } });
    expect(refs(world.repo)).not.toContain(request.runId);
    expect(worktrees(world.repo)).not.toContain('comparisons');
  });
}, 120_000);

test("a workspace that can't be made gives an error result with the port's message", async () => {
  await inWorld(async (world) => {
    const broken: WorkspacePort = {
      ...world.workspace,
      create: async () => {
        throw new PortError('workspace', 'create', 'unavailable', 'setup failed: no network');
      },
    };
    const trial = await runTrial({ ...world.request('a'), workspace: broken });
    expect(trial.result.outcome).toBe('error');
    expect(JSON.stringify(trial.result.errors)).toContain('setup failed: no network');
    expect(worktrees(world.repo)).not.toContain('comparisons');
  });
}, 120_000);

test("a trial's result.json is written through its redactor, so a credential its session gave is masked", async () => {
  await inWorld(async (world) => {
    const secret = 'sk-trial-secret-0123456789';
    const leaking: Harness = {
      ...world.harness,
      run: async () => {
        throw new Error(`refused with key ${secret}`);
      },
    };
    const request = world.request('a');
    const trial = await runTrial({
      ...request,
      agent: { ...request.agent, harness: leaking },
      redact: redactor([secret]),
    });
    const written = readFileSync(join(trial.callDir ?? '', 'result.json'), 'utf8');
    expect(written).toContain('[redacted]');
    expect(written).not.toContain(secret);
  });
}, 120_000);

/** A script stage in the repository, and a trial request for it at the repository's head with no agent. */
async function scriptTrial(body: string, repo: TempRepo, consumes: Record<string, Supplied>) {
  const fixture = join(import.meta.dir, '..', 'fixtures', 'repo', '.sail');
  mkdirSync(join(repo.dir, '.sail'), { recursive: true });
  cpSync(join(fixture, 'project.yaml'), join(repo.dir, '.sail', 'project.yaml'));
  cpSync(join(fixture, 'fake'), join(repo.dir, '.sail', 'fake'), { recursive: true });
  const stageDir = join(repo.dir, '.sail', 'stages', 'gate');
  mkdirSync(stageDir, { recursive: true });
  writeFileSync(join(stageDir, 'run.sh'), `#!/bin/bash\n${body}\n`);
  chmodSync(join(stageDir, 'run.sh'), 0o755);
  const step = script('gate', {
    run: './run.sh',
    consumes: { cut: value(z.number()), note: file('note.txt') },
    output: z.object({ verdict: z.string() }),
  });
  const adapters = await fakeAdapters(repo.dir, repo.env);
  const base = repo.git('rev-parse', 'HEAD');
  const runId = newRunId('replay');
  return {
    request: {
      dir: join(repo.dir, '.sail-runs', 'replays', runId),
      runId,
      header: { branch: 'replay/gate', repository: { baseSha: base } },
      stageFile: join(stageDir, 'stage.ts'),
      step,
      call: 1,
      stageIndex: 0,
      supplied: consumes,
      workspace: adapters.ports.workspace,
      root: repo.dir,
      config: join(repo.dir, '.sail', 'project.yaml'),
      env: repo.env,
    } satisfies TrialRequest,
  };
}

test('a trial of a script step has no agent, runs at the given commit, and leaves its output and no worktree', async () => {
  await withTempRepo(async (repo) => {
    const note = join(repo.dir, 'note.txt');
    writeFileSync(note, 'hello');
    const { request } = await scriptTrial(
      'printf \'{"verdict":"%s-%s"}\\n\' "$(cat "$INPUT_CUT")" "$(cat "$INPUT_NOTE")"',
      repo,
      {
        cut: { kind: 'value', value: 0.5, from: 'x' },
        note: { kind: 'file', path: note, from: note },
      },
    );
    const trial = await runTrial(request);
    expect(trial.result.outcome).toBe('passed');
    expect(trial.result.output).toEqual({ verdict: '0.5-hello' });
    expect(existsSync(join(trial.callDir ?? '', 'result.json'))).toBe(true);
    expect(worktrees(repo).trim().split('\n')).toHaveLength(1);
  });
}, 120_000);

test("a trial given the run's copy of its workflow package runs its step with SAIL_PACKAGE naming it", async () => {
  await withTempRepo(async (repo) => {
    const note = join(repo.dir, 'note.txt');
    writeFileSync(note, 'hello');
    const copy = join(repo.dir, 'pkg-copy');
    const { request } = await scriptTrial('printf \'{"verdict":"%s"}\\n\' "$SAIL_PACKAGE"', repo, {
      cut: { kind: 'value', value: 0.5, from: 'x' },
      note: { kind: 'file', path: note, from: note },
    });
    const trial = await runTrial({ ...request, workflowPackage: copy });
    expect(trial.result.output).toEqual({ verdict: copy });
  });
}, 120_000);

test('a trial of a script step that exits with an unmapped code ends error', async () => {
  await withTempRepo(async (repo) => {
    const note = join(repo.dir, 'note.txt');
    writeFileSync(note, 'hello');
    const { request } = await scriptTrial('exit 7', repo, {
      cut: { kind: 'value', value: 0.5, from: 'x' },
      note: { kind: 'file', path: note, from: note },
    });
    const trial = await runTrial(request);
    expect(trial.result.outcome).toBe('error');
    expect(worktrees(repo).trim().split('\n')).toHaveLength(1);
  });
}, 120_000);
