// One trial (CONTEXT.md, Trial): a recorded call run again under one side of a comparison, on its recorded `$STAGE_IN`,
// in a workspace of its own at the run's base. A set replay's trial has no side: it runs a script or agent step with
// the execution its caller resolved, at the entry's commit. It journals nothing, claims nothing and pushes nothing, and leaves a
// result and no worktree and no run ref. A killed process leaves the worktree behind: `git worktree prune` clears the
// registration once `sail clean` archives the run.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Harness } from '../ports/harness';
import type { WorkspacePort } from '../ports/workspace';
import type { AgentStep, ScriptStep } from '../sdk/steps';
import type { Supplied } from './bindings';
import { type AgentExecution, callProblems, runCall } from './call';
import { aliasOf, type ModelPrice, type ProjectConfig, settingsOf } from './config';
import { pricedHarness } from './price';
import type { Redactor } from './redact';
import type { RunHeader } from './run-header';
import type { Variant } from './variant';

export interface TrialRequest {
  /** The trial's run directory. */
  dir: string;
  runId: string;
  /** Only the branch and the repository's base commit are read. */
  header: { branch?: RunHeader['branch']; repository?: Pick<NonNullable<RunHeader['repository']>, 'baseSha'> };
  stageFile: string;
  step: AgentStep | ScriptStep;
  call: number;
  stageIndex: number;
  supplied: Record<string, Supplied>;
  /** What an agent step runs on. A script step takes none. */
  agent?: AgentExecution;
  workspace: WorkspacePort;
  /** The directory that holds `.sail/`. */
  root: string;
  /** The path of `project.yaml`. */
  config: string;
  /** The source run's copy of its workflow package: what `SAIL_PACKAGE` names. Left out when the run names none. */
  workflowPackage?: string;
  env?: NodeJS.ProcessEnv | Record<string, string | undefined>;
  portVariables?: Parameters<typeof runCall>[0]['portVariables'];
  signal?: AbortSignal;
  /** Masks credentials in what the trial writes into the run's directory, as the run's own calls are. */
  redact?: Redactor;
}

/** What a trial left: its `result.json` as written, and where. */
export interface TrialResult {
  result: Record<string, unknown>;
  /** The call's directory, absolute: the trial's `result.json` is `result.json` in it. Undefined for a trial that never ran. */
  callDir?: string;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Runs the trial. A workspace that can't be made is an `error` result, so one bad trial doesn't end a comparison. */
export async function runTrial(request: TrialRequest): Promise<TrialResult> {
  const { dir, runId, header, workspace, step } = request;
  const problems = callProblems(step, request.supplied, ...(request.agent === undefined ? [] : [request.agent]));
  if (problems.length > 0) throw new Error(problems.join('\n'));
  mkdirSync(dir, { recursive: true });
  const ref = { runId, runDir: dir };
  let created: Awaited<ReturnType<WorkspacePort['create']>>;
  try {
    created = await workspace.create(ref, {
      branch: header.branch ?? '',
      ...(header.repository === undefined ? {} : { base: header.repository.baseSha }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
  } catch (error) {
    return {
      result: { outcome: 'error', errors: [{ reason: 'port', message: messageOf(error) }], usage: { costUsd: 0 } },
    };
  }
  try {
    const ran = await runCall({
      runDir: dir,
      runId,
      stageIndex: request.stageIndex,
      call: request.call,
      definition: step,
      stageFile: request.stageFile,
      workspace: created.path,
      root: request.root,
      branch: header.branch ?? '',
      config: request.config,
      ...(request.workflowPackage === undefined ? {} : { workflowPackage: request.workflowPackage }),
      supplied: request.supplied,
      ...(request.agent === undefined ? {} : { agent: request.agent }),
      ...(request.env === undefined ? {} : { env: request.env as NodeJS.ProcessEnv }),
      ...(request.portVariables === undefined ? {} : { portVariables: request.portVariables }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      ...(request.redact === undefined ? {} : { redact: request.redact }),
    });
    return { result: ran.result, callDir: ran.paths.dir };
  } finally {
    const released = await workspace.release(ref, false).catch(() => undefined);
    if (released?.ref !== undefined) await workspace.removeRunRef(runId);
  }
}

export interface SideInput {
  /** The model id, named harness, effort and price the run's roster froze for the stage. */
  entry: { model?: string; harness?: string; effort?: AgentStep['effort']; price?: ModelPrice };
  /** The step's own effort, which wins over side B's variant alias's. */
  stepEffort?: AgentStep['effort'];
  config: ProjectConfig;
  /** The config's default harness, and the named ones the sides reach. */
  harness: Harness;
  named: Readonly<Record<string, Harness>>;
}

/**
 * What a side runs on: side A the roster's frozen model, harness and price, side B the variant's alias and its price
 * when it names a model, else A's. A side runs at the roster's frozen effort, and side B at its variant's, else on a
 * variant alias at the step's own or that alias's, as a run of the step on it would. A priced side counts its tokens
 * at the price, as the run's own calls were. No backups: a trial that hits the usage limit ends `error`.
 */
export function sideExecution(
  side: 'a' | 'b',
  input: SideInput,
  variant: Variant,
): AgentExecution | { refused: string } {
  const { entry, config } = input;
  let model = entry.model;
  let harnessName = entry.harness;
  let price = entry.price;
  let effort = entry.effort;
  if (side === 'b' && variant.model !== undefined) {
    const target = aliasOf(config, variant.model);
    if (target === undefined) return { refused: `the model alias '${variant.model}' is not defined` };
    model = target.model;
    harnessName = target.harness;
    const settings = settingsOf(config, variant.model);
    price = settings.price;
    effort = input.stepEffort ?? settings.effort;
  }
  if (side === 'b' && variant.effort !== undefined) effort = variant.effort;
  if (model === undefined) return { refused: 'the run recorded no model for the stage' };
  const raw = harnessName === undefined ? input.harness : input.named[harnessName];
  if (raw === undefined) {
    return { refused: `the harness '${harnessName}' is not defined in .sail/project.yaml's adapters.harnesses` };
  }
  const harness = price === undefined ? raw : pricedHarness(raw, price);
  const { conventions } = config;
  return {
    harness,
    model,
    ...(effort === undefined ? {} : { effort }),
    ...(harnessName === undefined ? {} : { harnessName }),
    ...(conventions === undefined ? {} : { conventions }),
  };
}

/** The trial's directory inside a comparison: `trials/c<call>-<a|b><i>`. */
export const trialName = (call: number, side: 'a' | 'b', index: number): string => `c${call}-${side}${index}`;

export const trialDir = (comparisonDir: string, call: number, side: 'a' | 'b', index: number): string =>
  join(comparisonDir, 'trials', trialName(call, side, index));
