// The set replay (CONTEXT.md, Set replay): `bun scripts/replay-set.ts [-n <trials>]` runs every replay entry of
// `.sail/replay/` again under the working tree's definition (its prompts, its model aliases, its workflow settings), at
// the commit each entry saw, and prints the three scores, or says why the replay is not clean. It spends real dollars
// on the configured harness, within the replay cap. `add <run directory> <stage> …` copies one recorded call into the
// set; see `addEntry`.
//
// The scoring and the set's shape live in `scripts/replay/`, beside this script, which calls the engine's trial: a `.ts` under `.sail/` cannot import
// `src/`, and a lib under `.sail/lib/` must be reached by a workflow's run test. All are gate files with the set.
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { BUILTINS } from '../src/adapters/index';
import { portVariableResolver, resolveAdapters } from '../src/engine/adapters';
import { agreementKey, agrees } from '../src/engine/agreement';
import type { Supplied } from '../src/engine/bindings';
import type { AgentExecution } from '../src/engine/call';
import { asStep, callProblems } from '../src/engine/call';
import { isTryName } from '../src/engine/call-dir';
import { aliasOf, readConfig, settingsOf } from '../src/engine/config';
import { loadStageFile } from '../src/engine/definitions';
import { readJournal } from '../src/engine/journal';
import { systemKeepAwake } from '../src/engine/keep-awake';
import { loadWorkflow } from '../src/engine/load-workflow';
import { suppliedFrom } from '../src/engine/recorded-call';
import { credentialValues, redactor } from '../src/engine/redact';
import { readRunHeader } from '../src/engine/run-header';
import { newRunId } from '../src/engine/run-id';
import { findSailDir } from '../src/engine/sail-dir';
import { formatIssue } from '../src/engine/schemas';
import { runTrial, type SideInput, sideExecution } from '../src/engine/trial';
import { packageOption, resolveWorkflowPackage } from '../src/engine/workflow-package';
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
  verdicts(stage: string, output: unknown): Record<string, unknown>;
  usd(n: number): string;
}

const LIB = join(import.meta.dir, 'replay');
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

/**
 * The output schema with every boolean made an enum of `true` and `false`, so the agreement key compares it: a set
 * replay's expected agreement counts a boolean verdict, such as check-fix's `resolved`, which a comparison's agreement
 * leaves out.
 */
function withVerdicts(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withVerdicts);
  if (typeof schema !== 'object' || schema === null) return schema;
  const node = Object.fromEntries(Object.entries(schema).map(([name, sub]) => [name, withVerdicts(sub)]));
  if (node.type !== 'boolean') return node;
  const { type: _boolean, ...rest } = node;
  return { ...rest, enum: [true, false] };
}

const costOf = (result: Record<string, unknown>): number =>
  (result.usage as { costUsd?: number } | undefined)?.costUsd ?? 0;

/**
 * What every try of a trial's call spent: a corrected agent call writes one `result.json` per try, in `call-N/` and its
 * `try-M/`, and returns only the last.
 */
function triedCost(callDir: string | undefined, last: Record<string, unknown>): number {
  if (callDir === undefined) return costOf(last);
  const dir = isTryName(basename(callDir)) ? dirname(callDir) : callDir;
  const files = [
    join(dir, 'result.json'),
    ...readdirSync(dir)
      .filter(isTryName)
      .map((name) => join(dir, name, 'result.json')),
  ];
  const read = files.filter((file) => existsSync(file));
  if (read.length === 0) return costOf(last);
  return read.reduce((sum, file) => sum + costOf(JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>), 0);
}

/** Replays the set at `<root>/.sail/replay/` and prints the result. 0 when clean, 1 when not. */
export async function replaySet(options: ReplayOptions): Promise<0 | 1> {
  const { trials, env } = options;
  const [setLib, scoreLib] = [await loadSetLib(), await loadScoreLib()];
  const { estimate, overEstimate, remaining, score, formatScores, notClean, usd, verdicts } = scoreLib;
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
  // A trial's script finds the package's files through SAIL_PACKAGE, as a run's step does.
  const named = resolveWorkflowPackage(config, root);
  const workflowPackage = 'refused' in named ? undefined : named.package?.dir;

  const loadedSettings = new Map<string, { settings: Record<string, unknown>; file: string } | { refused: string }>();
  const workflowSettings = async (name: string) => {
    const known = loadedSettings.get(name);
    if (known !== undefined) return known;
    const pkg = resolveWorkflowPackage(config, root);
    const loaded = 'refused' in pkg ? pkg : await loadWorkflow(sailDir, name, packageOption(pkg));
    const read =
      'refused' in loaded
        ? loaded
        : loaded.settings === undefined || loaded.settingsFile === undefined
          ? { refused: `the workflow '${name}' declares no settings` }
          : { settings: loaded.settings, file: loaded.settingsFile };
    loadedSettings.set(name, read);
    return read;
  };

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
      // The settings a run of the workflow gets: its settings.json checked against its declared schema, defaults applied.
      const read = await workflowSettings(entry.workflow);
      if ('refused' in read) return cannot(`${entry.id}: ${read.refused}`);
      const { settings, file } = read;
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
      schema: withVerdicts(z.toJSONSchema(step.output, { target: 'draft-07', io: 'input' })) as Record<string, unknown>,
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
        let ran: Awaited<ReturnType<typeof runTrial>>;
        try {
          ran = await runTrial({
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
            ...(workflowPackage === undefined ? {} : { workflowPackage }),
            env: env as NodeJS.ProcessEnv,
            portVariables,
            signal: controller.signal,
            redact,
          });
        } catch (error) {
          return cannot(`${entry.id}: the trial threw: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (controller.signal.aborted) return cannot(`${entry.id}: the replay was interrupted`);
        const outcome = String(ran.result.outcome);
        const costUsd = triedCost(ran.callDir, ran.result);
        spent += costUsd;
        const key = agreementKey(one.schema, ran.result.output);
        const wanted = agreementKey(one.schema, entry.expected.output);
        const agreed =
          agrees({ outcome, key: key.key }, { outcome: entry.expected.outcome, key: wanted.key }) &&
          Bun.deepEquals(verdicts(entry.stage, ran.result.output), verdicts(entry.stage, entry.expected.output));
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

export interface AddOptions {
  cwd: string;
  /** The recorded run's directory. */
  runDir: string;
  stage: string;
  /** The call to copy: the stage's last when left out. */
  call?: number;
  /** The commit the call saw, when it isn't the run's base: a call made after the run committed. */
  commit?: string;
  env: Readonly<Record<string, string | undefined>>;
  stdout(text: string): void;
  stderr(text: string): void;
}

interface LeakLib {
  denylist(): { denied: unknown[] };
  scanLine(file: string, line: number, added: string, denied: unknown[]): { kind: string; match: string }[];
}

const HOME_PATH = /\/(?:Users|home)\/[^/\s"']+\//;

/** The files under `dir`, as paths relative to it. */
const filesUnder = (dir: string): string[] =>
  (readdirSync(dir, { recursive: true }) as string[]).filter((path) => statSync(join(dir, path)).isFile()).sort();

/**
 * The repository path of a roster origin: a `repo:<path>` as it is, and a `package:<name>/<path>` under the workflow
 * package the config of `sailDir` names, when the package is in this repository. Anything else is undefined.
 */
function originPath(origin: string, sailDir: string): string | undefined {
  if (origin.startsWith('repo:')) return origin.slice('repo:'.length);
  const config = readConfig(sailDir);
  if (!origin.startsWith('package:') || 'issues' in config) return undefined;
  const root = realpathSync(dirname(sailDir));
  const resolved = resolveWorkflowPackage(config, root);
  const pkg = 'refused' in resolved ? undefined : resolved.package;
  const prefix = `package:${pkg?.name}/`;
  if (pkg === undefined || !origin.startsWith(prefix)) return undefined;
  const path = relative(root, join(pkg.dir, origin.slice(prefix.length)));
  return path.startsWith('..') ? undefined : path.split(sep).join('/');
}

/**
 * Copies one recorded call into the set: its `in/` as recorded (the machine's home directory written as `$HOME`), its
 * recorded outcome and output as the proposed expected result, and `entry.json`. Every check comes before any write.
 * Prints each line of the copied files that the leak check's scan flags or that names a home-directory path, and ends 1
 * when there is one, leaving the entry for the person to judge. 0 when the entry is clean.
 */
export async function addEntry(options: AddOptions): Promise<0 | 1> {
  const refuse = (message: string): 1 => {
    options.stderr(`replay-set add: ${message}\n`);
    return 1;
  };
  const found = findSailDir(options.cwd);
  if ('refused' in found) return refuse(found.refused);
  const root = join(found.dir, '..');
  const { runDir, stage } = options;
  if (!existsSync(join(runDir, 'run.json'))) return refuse(`${runDir} is not a run directory`);
  const header = readRunHeader(runDir);
  const roster = header.stages[stage];
  if (roster === undefined)
    return refuse(`the run has no stage '${stage}': its stages are ${Object.keys(header.stages).join(', ')}`);
  if ('steps' in roster && roster.steps !== undefined)
    return refuse(`${stage} is a multi-step stage: a replay entry takes a single step`);
  const origin = originPath(roster.origin, found.dir);
  if (origin === undefined) return refuse(`${stage} comes from ${roster.origin}, not from this repository`);
  const calls = readJournal(runDir)
    .entries.filter((line) => line.stage === stage && line.step === undefined)
    .sort((a, b) => a.call - b.call);
  const line = options.call === undefined ? calls.at(-1) : calls.find((one) => one.call === options.call);
  if (line === undefined)
    return refuse(
      `${stage} has no ${options.call === undefined ? 'call' : `call ${options.call}`} in run ${header.runId}`,
    );
  if (line.outcome !== 'done' && line.outcome !== 'passed')
    return refuse(`${line.key} ended ${line.outcome}: only a call that ended done or passed is copied`);
  const commit = options.commit ?? header.repository?.baseSha;
  if (commit === undefined) return refuse(`run ${header.runId} records no base commit: pass --commit <sha>`);
  const held = Bun.spawnSync(['git', '-C', root, 'cat-file', '-e', `${commit}^{commit}`], {
    env: options.env as Record<string, string>,
  });
  if (held.exitCode !== 0) return refuse(`the commit ${commit} is not in this clone`);
  const source = header.runId.replace(/-[0-9A-Z]{26}$/, '');
  const id = `${source}-${stage}-${line.call}`;
  const setDir = join(found.dir, 'replay');
  const folder = join(setDir, id);
  if (existsSync(folder)) return refuse(`${id} is already in the set`);

  const resultFile = join(runDir, line.resultPath);
  const result = JSON.parse(readFileSync(resultFile, 'utf8')) as {
    outcome: string;
    output: unknown;
    usage?: { costUsd?: number };
    harness?: { model?: string };
  };
  const inDir = join(dirname(resultFile), 'in');
  if (!existsSync(inDir) || readdirSync(inDir).length === 0) return refuse(`${line.key} recorded no in/`);
  const home = options.env.HOME ?? homedir();

  // The settings bindings: a recorded value that is an object whose every key is one of the run's settings, equal to it.
  const settings: Record<string, string[]> = {};
  for (const name of readdirSync(inDir)) {
    if (!name.endsWith('.json') || header.settings === undefined) continue;
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(join(inDir, name), 'utf8'));
    } catch {
      continue;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    const keys = Object.keys(value);
    const same = keys.every(
      (key) => JSON.stringify((value as Record<string, unknown>)[key]) === JSON.stringify(header.settings?.[key]),
    );
    if (keys.length > 0 && same) settings[name.slice(0, -'.json'.length)] = keys;
  }

  // Everything checked: write the entry.
  mkdirSync(join(folder, 'in'), { recursive: true });
  const copied: string[] = [];
  for (const name of filesUnder(inDir)) {
    const from = join(inDir, name);
    const to = join(folder, 'in', name);
    mkdirSync(dirname(to), { recursive: true });
    const bytes = readFileSync(from);
    if (bytes.includes(0)) copyFileSync(from, to);
    else {
      const text = bytes.toString('utf8');
      writeFileSync(to, home === '' ? text : text.split(home).join('$HOME'));
      copied.push(name);
    }
  }
  writeFileSync(
    join(folder, 'entry.json'),
    `${JSON.stringify(
      {
        stage,
        origin,
        workflow: header.workflow.name,
        kind: roster.kind ?? 'agent',
        runId: header.runId,
        key: line.key,
        call: line.call,
        commit,
        recorded: {
          outcome: result.outcome,
          costUsd: result.usage?.costUsd ?? 0,
          ...(result.harness?.model === undefined ? {} : { model: result.harness.model }),
        },
        ...(Object.keys(settings).length === 0 ? {} : { settings }),
      },
      null,
      2,
    )}\n`,
  );
  // The recorded output may name the machine's home too, such as the path of the leak check's denylist.
  const expected = `${JSON.stringify({ outcome: result.outcome, output: result.output }, null, 2)}\n`;
  writeFileSync(join(folder, 'expected.json'), home === '' ? expected : expected.split(home).join('$HOME'));

  const scan = (await import(join(import.meta.dir, '..', '.sail', 'lib', 'leak-scan.mjs'))) as LeakLib;
  const { denied } = scan.denylist();
  let flagged = 0;
  for (const name of [...copied.map((n) => join('in', n)), 'entry.json', 'expected.json']) {
    const shown = `.sail/replay/${id}/${name.split('\\').join('/')}`;
    for (const [i, text] of readFileSync(join(folder, name), 'utf8').split('\n').entries()) {
      for (const hit of scan.scanLine(shown, i + 1, text, denied)) {
        options.stdout(`${shown}:${i + 1}: ${hit.kind}\n`);
        flagged++;
      }
      if (HOME_PATH.test(text)) {
        options.stdout(`${shown}:${i + 1}: home\n`);
        flagged++;
      }
    }
  }
  options.stdout(
    `replay-set add: ${id} written to ${setDir}${flagged === 0 ? '' : `; ${flagged} line${flagged === 1 ? '' : 's'} flagged above`}\n`,
  );
  return flagged === 0 ? 0 : 1;
}

const USAGE =
  'usage: bun scripts/replay-set.ts [-n <trials 1-20>]\n       bun scripts/replay-set.ts add <run directory> <stage> [--call <n>] [--commit <sha>]\n';

/** The command line: `-n <trials>`, or `add …`. The exit code. */
export async function main(argv: string[]): Promise<number> {
  const out = (text: string) => process.stdout.write(text);
  const err = (text: string) => process.stderr.write(text);
  if (argv[0] === 'add') {
    const [, runDir, stage, ...rest] = argv;
    const flags = new Map<string, string>();
    for (let i = 0; i < rest.length; i += 2) flags.set(rest[i] ?? '', rest[i + 1] ?? '');
    const call = flags.get('--call');
    if (
      runDir === undefined ||
      stage === undefined ||
      [...flags.keys()].some((flag) => flag !== '--call' && flag !== '--commit') ||
      (call !== undefined && !/^\d+$/.test(call))
    ) {
      err(USAGE);
      return 2;
    }
    return addEntry({
      cwd: process.cwd(),
      runDir,
      stage,
      ...(call === undefined ? {} : { call: Number(call) }),
      ...(flags.has('--commit') ? { commit: flags.get('--commit') ?? '' } : {}),
      env: process.env,
      stdout: out,
      stderr: err,
    });
  }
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
