// The set replay (CONTEXT.md, Set replay): `bun scripts/replay-set.ts [-n <trials>]` runs every replay entry of
// `.sail/replay/` again under the working tree's definition (its prompts, its model aliases, its workflow settings), at
// the commit each entry saw, and prints the three scores, or says why the replay is not clean. It spends real dollars
// on the configured harness, within the replay cap. `add <run directory> <stage> …` copies one recorded call into the
// set; see `addEntry`.
//
// The scoring and the set's shape live in `.sail/lib/replay/` so they are gate files with the set; this script is the
// part that calls the engine's trial, and lives here because a `.ts` under `.sail/` cannot import `src/`.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { BUILTINS } from '../src/adapters/index';
import { portVariableResolver, resolveAdapters } from '../src/engine/adapters';
import { agreementKey, agrees } from '../src/engine/agreement';
import type { Supplied } from '../src/engine/bindings';
import type { AgentExecution } from '../src/engine/call';
import { asStep, callProblems } from '../src/engine/call';
import { aliasOf, readConfig, settingsOf } from '../src/engine/config';
import { loadStageFile } from '../src/engine/definitions';
import { systemKeepAwake } from '../src/engine/keep-awake';
import { suppliedFrom } from '../src/engine/recorded-call';
import { credentialValues, redactor } from '../src/engine/redact';
import { newRunId } from '../src/engine/run-id';
import { findSailDir } from '../src/engine/sail-dir';
import { formatIssue } from '../src/engine/schemas';
import { runTrial, type SideInput, sideExecution } from '../src/engine/trial';
import type { Harness } from '../src/ports/harness';
import type { AgentStep, ScriptStep } from '../src/sdk/steps';

/** A replay entry as `readSet` returns it. */
export interface Entry {
  id: string;
  stage: string;
  origin: string;
  workflow: string;
  kind: string;
  runId: string;
  key: string;
  call: number;
  commit: string;
  recorded: { outcome: string; costUsd: number; model?: string };
  settings?: Record<string, string[]>;
  expected: { outcome: string; output: unknown };
}
interface Result {
  id: string;
  outcome: string;
  costUsd: number;
  agrees: boolean;
}
interface Scores {
  agreement: { agreeing: number; total: number };
  passRate: { passing: number; total: number };
  perRun: { usd: number; runs: number };
}
export interface SetLib {
  SET_DIR: string;
  CAP_FILE: string;
  readSet(dir: string): { entries?: Entry[]; problem?: string };
  readCap(dir: string): { maxUsd?: number; problem?: string };
}
export interface ScoreLib {
  estimate(entries: Entry[], trials: number): number;
  overEstimate(estimate: number, cap: number): boolean;
  remaining(cap: number, spent: number): number;
  score(entries: Entry[], results: Result[], trials: number): Scores;
  formatScores(scores: Scores): string[];
  notClean(which: string, detail: string): string;
  usd(n: number): string;
}

const LIB = join(import.meta.dir, '..', '.sail', 'lib', 'replay');
export const loadSetLib = async (): Promise<SetLib> => (await import(join(LIB, 'set.mjs'))) as SetLib;
export const loadScoreLib = async (): Promise<ScoreLib> => (await import(join(LIB, 'score.mjs'))) as ScoreLib;

export interface ReplayOptions {
  cwd: string;
  trials: number;
  env: Readonly<Record<string, string | undefined>>;
  stdout(text: string): void;
  stderr(text: string): void;
  signal?: AbortSignal;
}

/** An entry ready to run: its step, supplied bindings and, for an agent step, what it runs on. */
interface Ready {
  entry: Entry;
  stageFile: string;
  step: AgentStep | ScriptStep;
  supplied: Record<string, Supplied>;
  agent?: AgentExecution;
  schema: Record<string, unknown>;
}

const errorsOf = (result: Record<string, unknown>): { reason?: string; message?: string }[] =>
  Array.isArray(result.errors) ? (result.errors as { reason?: string; message?: string }[]) : [];

/** Replays the set at `<root>/.sail/replay/` and prints the result. 0 when clean, 1 when not. */
export async function replaySet(options: ReplayOptions): Promise<0 | 1> {
  const { trials, env } = options;
  const [setLib, scoreLib] = [await loadSetLib(), await loadScoreLib()];
  const { estimate, overEstimate, remaining, score, formatScores, notClean, usd } = scoreLib;
  const notCleanEnd = (which: string, detail: string): 1 => {
    options.stdout(`${notClean(which, detail)}\n`);
    return 1;
  };
  const cannot = (detail: string): 1 => notCleanEnd('cannot finish', detail);

  const found = findSailDir(options.cwd);
  if ('refused' in found) return cannot(found.refused);
  const sailDir = found.dir;
  const root = join(sailDir, '..');
  const config = readConfig(sailDir);
  if ('issues' in config)
    return cannot(config.issues.map((issue) => formatIssue({ ...issue, file: '.sail/project.yaml' })).join('; '));

  const setDir = join(sailDir, 'replay');
  const read = setLib.readSet(setDir);
  if (read.entries === undefined) return cannot(read.problem ?? 'the replay set is unreadable');
  const entries = read.entries;
  const cap = setLib.readCap(setDir);
  if (cap.maxUsd === undefined) return cannot(cap.problem ?? 'the replay cap is unreadable');
  const maxUsd = cap.maxUsd;
  if (entries.length === 0) return cannot('the replay set holds no entries');

  const adapters = await resolveAdapters({ sailDir, config, builtins: BUILTINS, env, ports: ['harness', 'workspace'] });
  if ('issues' in adapters) return cannot(adapters.issues.map(formatIssue).join('; '));
  const workspace = adapters.ports.workspace;

  // Every entry is made ready before anything runs, so one that can't be replayed costs nothing.
  const ready: Ready[] = [];
  for (const entry of entries) {
    const held = Bun.spawnSync(['git', '-C', root, 'cat-file', '-e', `${entry.commit}^{commit}`], {
      env: env as Record<string, string>,
    });
    if (held.exitCode !== 0) return cannot(`${entry.id}: the commit ${entry.commit} is not in this clone`);
    const stageFile = join(root, entry.origin, 'stage.ts');
    if (!existsSync(stageFile)) return cannot(`${entry.id}: ${entry.origin}/stage.ts is not in the working tree`);
    const loaded = await loadStageFile(stageFile);
    if ('problem' in loaded) return cannot(`${entry.id}: ${loaded.problem}`);
    const definition = loaded.definitions.find((one) => one.name === entry.stage) ?? loaded.definitions[0];
    const step = definition?.kind === 'stage' ? asStep(definition) : definition;
    if (step === undefined || (step.kind !== 'agent' && step.kind !== 'script'))
      return cannot(`${entry.id}: ${entry.stage} is not a single agent or script step`);
    const supplied = suppliedFrom(step, join(setDir, entry.id, 'in'));
    if (supplied === undefined || 'patch' in supplied)
      return cannot(`${entry.id}: its recorded in/ holds a non-empty patch`);
    if (entry.settings !== undefined) {
      const file = join(sailDir, 'workflows', entry.workflow, 'settings.json');
      if (!existsSync(file))
        return cannot(
          `${entry.id}: ${entry.workflow} has no settings.json to read ${Object.keys(entry.settings).join(', ')} from`,
        );
      const settings = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
      for (const [binding, keys] of Object.entries(entry.settings)) {
        const missing = keys.filter((key) => !(key in settings));
        if (missing.length > 0)
          return cannot(`${entry.id}: ${entry.workflow}'s settings.json has no ${missing.join(', ')}`);
        supplied[binding] = {
          kind: 'value',
          value: Object.fromEntries(keys.map((key) => [key, settings[key]])),
          from: file,
        };
      }
    }
    let agent: AgentExecution | undefined;
    if (step.kind === 'agent') {
      const alias = step.model ?? 'default';
      const target = aliasOf(config, alias);
      if (target === undefined) return cannot(`${entry.id}: the model alias '${alias}' is not defined`);
      const settings = settingsOf(config, alias);
      const named = await adapters.harnesses(target.harness === undefined ? [] : [target.harness]);
      if ('issues' in named) return cannot(`${entry.id}: ${named.issues.map(formatIssue).join('; ')}`);
      const effort = step.effort ?? settings.effort;
      const input: SideInput = {
        entry: {
          model: target.model,
          ...(target.harness === undefined ? {} : { harness: target.harness }),
          ...(effort === undefined ? {} : { effort }),
          ...(settings.price === undefined ? {} : { price: settings.price }),
        },
        config,
        harness: adapters.ports.harness,
        named: named.ports as Readonly<Record<string, Harness>>,
      };
      const side = sideExecution('a', input, {});
      if ('refused' in side) return cannot(`${entry.id}: ${side.refused}`);
      agent = side;
    }
    const problems = callProblems(step, supplied, agent);
    if (problems.length > 0) return cannot(`${entry.id}: ${problems.join('; ')}`);
    ready.push({
      entry,
      stageFile,
      step,
      supplied,
      ...(agent === undefined ? {} : { agent }),
      schema: z.toJSONSchema(step.output, { target: 'draft-07', io: 'input' }) as Record<string, unknown>,
    });
  }

  const estimated = estimate(entries, trials);
  options.stdout(
    `replay: ${entries.length} entries, ${trials} trial${trials === 1 ? '' : 's'} each, estimate ${usd(estimated)} of cap ${usd(maxUsd)}\n`,
  );
  if (overEstimate(estimated, maxUsd)) {
    return notCleanEnd(
      'would pass the cap',
      `the estimate ${usd(estimated)} is over the cap ${usd(maxUsd)}; nothing was run`,
    );
  }

  const controller = new AbortController();
  const forward = () => controller.abort();
  options.signal?.addEventListener('abort', forward);
  if (options.signal?.aborted) controller.abort();
  const hold = systemKeepAwake(env).acquire();
  const portVariables = portVariableResolver({ sailDir, config, builtins: BUILTINS, env });
  const redact = redactor([...credentialValues(env), ...credentialValues(adapters.credentials)]);
  const replayRoot = join(root, '.sail-runs', 'replays', newRunId('replay'));
  mkdirSync(replayRoot, { recursive: true });
  const results: Result[] = [];
  let spent = 0;
  try {
    for (let index = 1; index <= trials; index++) {
      for (const one of ready) {
        const { entry } = one;
        if (controller.signal.aborted) return cannot(`${entry.id}: the replay was interrupted`);
        let step = one.step;
        let lowered = false;
        if (step.kind === 'agent') {
          const left = remaining(maxUsd, spent);
          if (left <= 0)
            return notCleanEnd('passed the cap', `spent ${usd(spent)} of the cap ${usd(maxUsd)} before ${entry.id}`);
          if (left < step.budget.maxUsd) {
            lowered = true;
            step = { ...step, budget: { ...step.budget, maxUsd: left } };
          }
        }
        const ran = await runTrial({
          dir: join(replayRoot, `${entry.id}-${index}`),
          runId: newRunId('replay'),
          header: { branch: `replay/${entry.id}`, repository: { baseSha: entry.commit } },
          stageFile: one.stageFile,
          step,
          call: entry.call,
          stageIndex: 0,
          supplied: one.supplied,
          ...(one.agent === undefined ? {} : { agent: one.agent }),
          workspace,
          root,
          config: join(sailDir, 'project.yaml'),
          env: env as NodeJS.ProcessEnv,
          portVariables,
          signal: controller.signal,
          redact,
        });
        if (controller.signal.aborted) return cannot(`${entry.id}: the replay was interrupted`);
        const outcome = String(ran.result.outcome);
        const costUsd = (ran.result.usage as { costUsd?: number } | undefined)?.costUsd ?? 0;
        spent += costUsd;
        const key = agreementKey(one.schema, ran.result.output);
        const wanted = agreementKey(one.schema, entry.expected.output);
        const agreed = agrees({ outcome, key: key.key }, { outcome: entry.expected.outcome, key: wanted.key });
        results.push({ id: entry.id, outcome, costUsd, agrees: agreed });
        options.stdout(`${entry.id} ${outcome} ${usd(costUsd)} ${agreed ? 'agrees' : 'differs'}\n`);
        const errors = errorsOf(ran.result);
        if (lowered && errors.some((error) => error.reason === 'budget_exceeded'))
          return notCleanEnd('passed the cap', `${entry.id} ran out of what was left of the cap ${usd(maxUsd)}`);
        if (spent > maxUsd)
          return notCleanEnd('passed the cap', `spent ${usd(spent)} over the cap ${usd(maxUsd)} at ${entry.id}`);
        if (outcome === 'error')
          return cannot(
            `${entry.id} ended error: ${errors.map((error) => error.message ?? error.reason).join('; ') || 'no reason given'}`,
          );
        const events = join(ran.callDir ?? '', 'port-events.ndjson');
        if (ran.callDir !== undefined && existsSync(events) && readFileSync(events, 'utf8').includes('"error:port"'))
          return cannot(`${entry.id}: a port call failed (see ${events})`);
      }
    }
  } finally {
    hold.release();
    options.signal?.removeEventListener('abort', forward);
  }
  for (const line of formatScores(score(entries, results, trials))) options.stdout(`${line}\n`);
  options.stdout('replay: clean\n');
  return 0;
}

const USAGE =
  'usage: bun scripts/replay-set.ts [-n <trials 1-20>]\n       bun scripts/replay-set.ts add <run directory> <stage> [--call <n>] [--commit <sha>]\n';

/** The command line: `-n <trials>`, or `add …`. The exit code. */
export async function main(argv: string[]): Promise<number> {
  const out = (text: string) => process.stdout.write(text);
  const err = (text: string) => process.stderr.write(text);
  let trials = 1;
  if (argv.length > 0) {
    if (
      argv.length !== 2 ||
      argv[0] !== '-n' ||
      !/^\d+$/.test(argv[1] ?? '') ||
      Number(argv[1]) < 1 ||
      Number(argv[1]) > 20
    ) {
      err(USAGE);
      return 2;
    }
    trials = Number(argv[1]);
  }
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return replaySet({
    cwd: process.cwd(),
    trials,
    env: process.env,
    stdout: out,
    stderr: err,
    signal: controller.signal,
  });
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
