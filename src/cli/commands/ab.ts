// `sail ab <run> <stage> --variant <key=value,…> [-n <trials>] [--last <K>] [--yes]`: runs a stage's recorded calls again
// as trials under side A, the recorded configuration, and side B, A with the variant, and prints what each side cost and
// how often it agreed with the recorded output (CONTEXT.md, Comparison). Every refusal comes before anything is written.
//
// Trials call `runCall` directly, one at a time, A and B alternating, each in a workspace of its own at the run's base.
// The adapters are the clone's current ones, so both sides share today's conditions. A killed `sail ab` can leave a
// trial's worktree behind: `git worktree prune` clears it once `sail clean` archives the run.
import { copyFileSync, mkdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { z } from 'zod';
import { BUILTINS } from '../../adapters/index';
import { portVariableResolver, resolveAdapters } from '../../engine/adapters';
import { agreementKey, agrees } from '../../engine/agreement';
import { callProblems } from '../../engine/call';
import {
  type Comparison,
  comparisonDir,
  listComparisons,
  type TrialResult as StoredTrial,
  sideStats,
  writeComparison,
} from '../../engine/comparison';
import { readConfig } from '../../engine/config';
import { systemKeepAwake } from '../../engine/keep-awake';
import { recordedCalls } from '../../engine/recorded-call';
import { credentialValues, redactor } from '../../engine/redact';
import { RUNS_DIR } from '../../engine/run-dir';
import { newRunId } from '../../engine/run-id';
import { resolveRun } from '../../engine/runs';
import { findSailDir } from '../../engine/sail-dir';
import { formatIssue } from '../../engine/schemas';
import { runTrial, type SideInput, sideExecution, trialDir } from '../../engine/trial';
import { applyVariant, formatVariant, parseVariant, variantProblems } from '../../engine/variant';
import type { Harness } from '../../ports/harness';
import { estimate } from '../estimate';
import { EXIT_FAILED, EXIT_OK, EXIT_REFUSED, type ExitCode } from '../exit-codes';
import { formatDuration, formatUsd, table } from '../format';
import type { Io, Parsed } from '../index';

const COMMAND = 'sail ab';
const DEFAULT_TRIALS = 5;
const MAX_TRIALS = 50;

/** A whole number in `[min, max]`, or why not. */
function whole(text: unknown, name: string, min: number, max: number, fallback: number): number | { refused: string } {
  if (text === undefined) return fallback;
  const n = typeof text === 'string' && /^\d+$/.test(text) ? Number(text) : Number.NaN;
  return n >= min && n <= max
    ? n
    : { refused: `${name} must be a whole number from ${min} to ${max}: ${String(text)}` };
}

const side = (label: string, ...rest: string[]) => [label, ...rest];

/** The report of a comparison: its header, the conditions, a row per side, the fields compared and where it is stored. */
export function formatReport(comparison: Comparison): string[] {
  const { a, b } = comparison.sides;
  const range = (r: { mean: number; min: number; max: number } | undefined, f: (n: number) => string) =>
    r === undefined ? '-' : `${f(r.mean)} (${f(r.min)}–${f(r.max)})`;
  const row = (label: 'a' | 'b') => {
    const stats = sideStats(comparison, label);
    const model = label === 'a' ? a.model : `${b.model} [${formatVariant(comparison.variant)}]`;
    const outcomes = Object.entries(stats.outcomes)
      .map(([outcome, n]) => `${outcome} ${n}/${stats.count}`)
      .join(', ');
    return side(
      label.toUpperCase(),
      model,
      range(stats.cost, formatUsd),
      range(stats.turns, (n) => n.toFixed(1)),
      range(stats.durationMs, formatDuration),
      outcomes === '' ? '-' : outcomes,
      `agree ${stats.agreeing}/${stats.count}`,
    );
  };
  const calls = comparison.calls.length;
  return [
    `sail ab: ${comparison.stage} of ${comparison.runId}, ${calls} call${calls === 1 ? '' : 's'}, ${comparison.trials} trials a side, ${comparison.status}`,
    "conditions: both sides ran now, on today's conventions and adapters",
    ...table([side('side', 'model', 'cost', 'turns', 'duration', 'outcomes', 'agreement'), row('a'), row('b')]),
    `compared: ${comparison.fields.join(', ')}`,
  ];
}

/** `sail ab ls`: the clone's comparisons, one row each. */
function list(sailDir: string, io: Io): ExitCode {
  const listed = listComparisons(sailDir);
  if (listed.length === 0) {
    io.stdout(`no comparisons in ${RUNS_DIR}\n`);
    return EXIT_OK;
  }
  const rows = listed.map(({ id, runId, comparison, problem }) => {
    if (comparison === undefined) {
      io.stderr(`${COMMAND}: ${id}: ${problem}\n`);
      return [id, runId, '?', '?', '?', '?', '?', '?', '?', '?'];
    }
    const a = sideStats(comparison, 'a');
    const b = sideStats(comparison, 'b');
    return [
      id,
      runId,
      comparison.stage,
      formatVariant(comparison.variant),
      `${comparison.trials} × ${comparison.calls.length}`,
      comparison.status,
      `${new Date(comparison.startedAt).toISOString().slice(0, 19)}Z`,
      a.count === 0 ? '-' : formatUsd(a.cost.mean),
      b.count === 0 ? '-' : formatUsd(b.cost.mean),
      `${b.agreeing}/${b.count}`,
    ];
  });
  const head = ['comparison', 'run', 'stage', 'variant', 'trials', 'status', 'started', 'A cost', 'B cost', 'agree'];
  for (const line of table([head, ...rows])) io.stdout(`${line}\n`);
  return EXIT_OK;
}

export async function ab(args: Parsed, io: Io): Promise<ExitCode> {
  const refuse = (message: string): ExitCode => {
    io.stderr(`${COMMAND}: ${message}\n`);
    return EXIT_REFUSED;
  };
  const found = findSailDir(io.cwd);
  if ('refused' in found) return refuse(found.refused);
  const sailDir = found.dir;
  const [runName, stage] = args.positionals;
  // `ls` and `show` read only what comparisons wrote: they stay usable while project.yaml is broken.
  if (runName === 'ls' && stage === undefined) return list(sailDir, io);
  if (runName === 'show') {
    if (stage === undefined) return refuse('usage: sail ab show <comparison>');
    const wanted = listComparisons(sailDir).find((c) => c.id === stage);
    if (wanted?.comparison === undefined) {
      return refuse(wanted === undefined ? `no comparison '${stage}' in ${RUNS_DIR}` : `${stage}: ${wanted.problem}`);
    }
    for (const line of formatReport(wanted.comparison)) io.stdout(`${line}\n`);
    return EXIT_OK;
  }
  const variantText = args.values.variant;
  if (runName === undefined || stage === undefined || typeof variantText !== 'string') {
    return refuse('usage: sail ab <run> <stage> --variant <key=value,…> [-n <trials>] [--last <K>] [--yes]');
  }
  const trials = whole(args.values.n, '-n', 1, MAX_TRIALS, DEFAULT_TRIALS);
  if (typeof trials === 'object') return refuse(trials.refused);
  const last = whole(args.values.last, '--last', 1, 1000, 1);
  if (typeof last === 'object') return refuse(last.refused);

  const config = readConfig(sailDir);
  if ('issues' in config) {
    for (const issue of config.issues) io.stderr(`${formatIssue({ ...issue, file: '.sail/project.yaml' })}\n`);
    return EXIT_REFUSED;
  }
  const run = resolveRun(sailDir, runName);
  if ('refused' in run) return refuse(run.refused);
  const variant = parseVariant(variantText, io.cwd);
  if ('refused' in variant) return refuse(variant.refused);

  const env = io.env ?? process.env;
  const adapters = await resolveAdapters({
    sailDir,
    config,
    builtins: BUILTINS,
    env,
    ports: ['harness', 'workspace'],
  });
  if ('issues' in adapters) {
    for (const issue of adapters.issues) io.stderr(`${formatIssue(issue)}\n`);
    return EXIT_REFUSED;
  }
  const workspace = adapters.ports.workspace;
  const recorded = await recordedCalls({ runDir: run.dir, stage, last, workspace });
  if ('refused' in recorded) return refuse(recorded.refused);
  const { header, step, calls } = recorded;
  const problems = variantProblems(variant, step, config);
  if (problems.length > 0) return refuse(problems.join('\n'));

  // The harnesses both sides reach: the roster's named one for A, the variant alias's for B.
  const entry: SideInput['entry'] = header.stages[stage] ?? {};
  const names = new Set<string>();
  if (entry.harness !== undefined) names.add(entry.harness);
  const target = variant.model === undefined ? undefined : config.models[variant.model];
  if (target !== undefined && typeof target === 'object' && 'harness' in target && target.harness !== undefined) {
    names.add(target.harness);
  }
  const named = await adapters.harnesses([...names].sort());
  if ('issues' in named) {
    for (const issue of named.issues) io.stderr(`${formatIssue(issue)}\n`);
    return EXIT_REFUSED;
  }
  const input = {
    entry,
    ...(step.effort === undefined ? {} : { stepEffort: step.effort }),
    config,
    harness: adapters.ports.harness,
    named: named.ports as Readonly<Record<string, Harness>>,
  };
  const agentA = sideExecution('a', input, variant);
  if ('refused' in agentA) return refuse(agentA.refused);
  const agentB = sideExecution('b', input, variant);
  if ('refused' in agentB) return refuse(agentB.refused);
  // What runTrial would refuse, refused here: before the estimate, the question and anything written.
  const checkB = applyVariant(step, variant, variant.prompt);
  const unrunnable = calls.flatMap((call) =>
    [
      ...callProblems(step, call.supplied, agentA).map((problem) => `A: ${problem}`),
      ...callProblems(checkB, call.supplied, agentB).map((problem) => `B: ${problem}`),
    ].map((problem) => `${call.key}: ${problem}`),
  );
  if (unrunnable.length > 0) return refuse([...new Set(unrunnable)].join('\n'));

  const spend = estimate(calls, trials, { model: agentA.model }, { model: agentB.model });
  const each = trials * calls.length;
  const perA = spend.a / each;
  io.stdout(
    `${COMMAND}: ${stage} of ${header.runId}, ${calls.length} call${calls.length === 1 ? '' : 's'}, ${trials} trials a side\n`,
  );
  io.stdout(
    `A  ${agentA.model}${agentA.effort === undefined ? '' : ` ${agentA.effort}`}  ${each} × ${formatUsd(perA)} = ${formatUsd(spend.a)}\n`,
  );
  io.stdout(
    spend.b === null
      ? `B  ${formatVariant(variant)}  ${agentB.model}  ${each} × unknown: no price for ${agentB.model}\n`
      : `B  ${formatVariant(variant)}  ${agentB.model}  ${each} × ${formatUsd(spend.b / each)} = ${formatUsd(spend.b)}\n`,
  );
  io.stdout(`total ${spend.b === null ? 'at least' : 'about'} ${formatUsd(spend.a + (spend.b ?? 0))}\n`);

  if (args.values.yes !== true) {
    if (io.confirm === undefined) return refuse('not a terminal: pass --yes to start');
    if (!(await io.confirm('start? [y/N] '))) {
      io.stdout(`${COMMAND}: not started\n`);
      return EXIT_OK;
    }
  }

  const id = newRunId('ab');
  const root = comparisonDir(run.dir, id);
  mkdirSync(root, { recursive: true });
  let promptFile: string | undefined;
  if (variant.prompt !== undefined) {
    promptFile = join(root, 'variant-prompt.md');
    copyFileSync(variant.prompt, promptFile);
  }
  const stepB = applyVariant(step, variant, promptFile);
  const jsonSchema = z.toJSONSchema(step.output, { target: 'draft-07', io: 'input' }) as Record<string, unknown>;
  const fields = new Set<string>();
  const recordedKeys = new Map<number, string>();
  for (const call of calls) {
    const k = agreementKey(jsonSchema, call.output);
    recordedKeys.set(call.call, k.key);
    for (const f of k.fields) fields.add(f);
  }
  const comparison: Comparison = {
    schema: 'sail.comparison.v1',
    id,
    runId: header.runId,
    stage,
    calls: calls.map((c) => c.call),
    trials,
    variant,
    sides: {
      a: {
        model: agentA.model,
        ...(agentA.harnessName === undefined ? {} : { harness: agentA.harnessName }),
        ...(agentA.effort === undefined ? {} : { effort: agentA.effort }),
        ...(step.permissions.tools === undefined ? {} : { tools: [...step.permissions.tools] }),
      },
      b: {
        model: agentB.model,
        ...(agentB.harnessName === undefined ? {} : { harness: agentB.harnessName }),
        ...(agentB.effort === undefined ? {} : { effort: agentB.effort }),
        ...(stepB.permissions.tools === undefined ? {} : { tools: [...stepB.permissions.tools] }),
      },
    },
    status: 'running',
    startedAt: new Date().toISOString(),
    estimate: spend,
    fields: [...fields].sort(),
    recorded: calls.map((c) => ({ call: c.call, outcome: c.outcome, costUsd: c.costUsd })),
    results: [],
  };
  writeComparison(run.dir, comparison);

  const controller = new AbortController();
  const unregister = io.onInterrupt?.(() => controller.abort());
  const hold = (io.keepAwake ?? systemKeepAwake(env)).acquire();
  const portVariables = portVariableResolver({ sailDir, config, builtins: BUILTINS, env });
  // A trial writes into the source run's directory, which the run keeps masked: mask it as a run does.
  const redact = redactor([...credentialValues(env), ...credentialValues(adapters.credentials)]);
  try {
    for (const call of calls) {
      for (let index = 1; index <= trials && !controller.signal.aborted; index++) {
        for (const label of ['a', 'b'] as const) {
          if (controller.signal.aborted) break;
          const dir = trialDir(root, call.call, label, index);
          const ran = await runTrial({
            dir,
            runId: newRunId('ab'),
            header,
            stageFile: recorded.stageFile,
            step: label === 'a' ? step : stepB,
            call: call.call,
            stageIndex: call.stageIndex,
            supplied: call.supplied,
            // The conventions the recorded call was given, a call's own `conventions` option's included.
            agent: {
              ...(label === 'a' ? agentA : agentB),
              ...(call.conventions === undefined ? {} : { callConventions: call.conventions }),
            },
            workspace,
            root: join(sailDir, '..'),
            config: join(sailDir, 'project.yaml'),
            ...(recorded.workflowPackage === undefined ? {} : { workflowPackage: recorded.workflowPackage }),
            env,
            portVariables,
            signal: controller.signal,
            redact,
          });
          if (controller.signal.aborted) break;
          const outcome = String(ran.result.outcome);
          const harness = ran.result.harness as { turns?: number } | undefined;
          const usage = ran.result.usage as { costUsd?: number } | undefined;
          const key = agreementKey(jsonSchema, ran.result.output);
          for (const f of key.fields) fields.add(f);
          const stored: StoredTrial = {
            call: call.call,
            side: label,
            index,
            outcome,
            costUsd: usage?.costUsd ?? 0,
            ...(typeof harness?.turns === 'number' ? { turns: harness.turns } : {}),
            ...(typeof ran.result.durationMs === 'number' ? { durationMs: ran.result.durationMs } : {}),
            agrees: agrees(
              { outcome, key: key.key },
              { outcome: call.outcome, key: recordedKeys.get(call.call) ?? '' },
            ),
            dir: relative(run.dir, dir),
          };
          comparison.results.push(stored);
          comparison.fields = [...fields].sort();
          writeComparison(run.dir, comparison);
          io.stdout(
            `${call.key} ${label.toUpperCase()} ${index}/${trials} ${outcome}  ${formatUsd(stored.costUsd)}  ${stored.turns ?? 0} turns  ${formatDuration(stored.durationMs ?? 0)}  ${stored.agrees ? 'agrees' : 'differs'}\n`,
          );
        }
      }
    }
  } catch (error) {
    // A trial that threw ends the comparison: stored as failed, not left running, then the error goes on.
    comparison.status = 'failed';
    comparison.finishedAt = new Date().toISOString();
    writeComparison(run.dir, comparison);
    throw error;
  } finally {
    hold.release();
    unregister?.();
  }
  comparison.status = controller.signal.aborted ? 'interrupted' : 'completed';
  comparison.finishedAt = new Date().toISOString();
  writeComparison(run.dir, comparison);
  for (const line of formatReport(comparison)) io.stdout(`${line}\n`);
  io.stdout(`stored: ${relative(io.cwd, join(root, 'comparison.json')) || root}\n`);
  return controller.signal.aborted ? EXIT_FAILED : EXIT_OK;
}
