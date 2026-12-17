// A stage's recorded calls, read for a comparison (CONTEXT.md, Comparison): each chosen call's recorded `$STAGE_IN` as
// supplied bindings, its recorded result, and every reason a trial can't reproduce it.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { WorkspacePort } from '../ports/workspace';
import type { AgentStep, ScriptStep } from '../sdk/steps';
import type { Supplied } from './bindings';
import { asStep } from './call';
import { loadStageFile } from './definitions';
import { readJournal } from './journal';
import { copiedStageFile } from './run-dir';
import { type RunHeader, readRunHeader } from './run-header';
import { registerWorkflowPackage, resolveRunPackage } from './workflow-package';

export interface RecordedCall {
  key: string;
  call: number;
  /** The stage's index in the run, which names its directory. */
  stageIndex: number;
  supplied: Record<string, Supplied>;
  outcome: string;
  output: unknown;
  costUsd: number;
  tokens?: { input: number; cacheRead: number; cacheWrite: number; output: number };
  turns?: number;
  durationMs?: number;
  /** The model id the recorded session ran on. */
  model?: string;
  startedAt: string;
  /** The recorded `$STAGE_IN`. */
  inDir: string;
  /** The conventions the recorded prompt was given, which a trial gives its session too. */
  conventions?: readonly string[];
}

export interface RecordedStage {
  header: RunHeader;
  stageFile: string;
  step: AgentStep;
  calls: RecordedCall[];
  /** The run's copy of its workflow package: what a trial's `SAIL_PACKAGE` names. Left out when the run names none. */
  workflowPackage?: string;
}

/** The parts of a call's `result.json` a comparison reads. */
interface RecordedResult {
  outcome?: string;
  output?: unknown;
  startedAt?: string;
  durationMs?: number;
  usage?: Record<string, number>;
  harness?: { turns?: number; model?: string };
  prompt?: { conventions?: unknown };
}

const short = (sha: string) => sha.slice(0, 7);

/** The supplied bindings the recorded `in/` holds for `step`'s `consumes`; a binding with no file is left unbound. */
export function suppliedFrom(
  step: AgentStep | ScriptStep,
  inDir: string,
): Record<string, Supplied> | { patch: string } | undefined {
  const supplied: Record<string, Supplied> = {};
  for (const [key, binding] of Object.entries(step.consumes)) {
    if (binding.kind === 'file') {
      const path = join(inDir, binding.name);
      if (existsSync(path)) supplied[key] = { kind: 'file', path, from: path };
    } else if (binding.kind === 'value') {
      const json = join(inDir, `${key}.json`);
      const txt = join(inDir, `${key}.txt`);
      if (existsSync(json))
        supplied[key] = { kind: 'value', value: JSON.parse(readFileSync(json, 'utf8')), from: json };
      else if (existsSync(txt)) supplied[key] = { kind: 'value', value: readFileSync(txt, 'utf8'), from: txt };
    } else if (binding.kind === 'gitDiff') {
      const path = join(inDir, `${key}.patch`);
      if (existsSync(path)) {
        const patch = readFileSync(path, 'utf8');
        if (patch.trim() !== '') return { patch: key };
        supplied[key] = { kind: 'gitDiff', patch, from: path };
      }
    }
  }
  return supplied;
}

/**
 * The last `last` calls of `stage` in the run at `runDir`, or every reason they can't be compared, one per line.
 * `workspace` says what the run committed to its workspace before each call.
 */
export async function recordedCalls(options: {
  runDir: string;
  stage: string;
  last: number;
  workspace: WorkspacePort;
}): Promise<RecordedStage | { refused: string }> {
  const { runDir, stage, last, workspace } = options;
  const header = readRunHeader(runDir);
  const entry = header.stages[stage];
  if (entry === undefined) {
    return { refused: `the run has no stage '${stage}': its stages are ${Object.keys(header.stages).join(', ')}` };
  }
  if ('steps' in entry && entry.steps !== undefined) {
    return { refused: `${stage} is a multi-step stage: a trial can't take a call's $STAGE_IN step by step` };
  }
  if (entry.kind === 'script') return { refused: `${stage} is a script stage: it has nothing to vary` };
  const baseSha = header.repository?.baseSha;
  if (baseSha === undefined) return { refused: `run ${header.runId} records no base commit` };

  const journal = readJournal(runDir).entries.filter((e) => e.stage === stage && e.step === undefined);
  const chosen = journal.sort((a, b) => a.call - b.call).slice(-last);
  if (journal.length === 0 || journal.length < last) {
    return { refused: `${stage} has ${journal.length} calls in run ${header.runId}, fewer than --last ${last}` };
  }

  // The run's own copy of its workflow package, as a resume loads it, so a stage importing through its name resolves.
  const workflowPackage = resolveRunPackage(runDir, header.runId, header.workflowPackage);
  if ('refused' in workflowPackage) return workflowPackage;
  const clash = workflowPackage.package === undefined ? undefined : registerWorkflowPackage(workflowPackage.package);
  if (clash !== undefined) return clash;
  const stageFile = copiedStageFile(runDir, entry.origin, join(runDir, 'definition', 'stage.ts'));
  const loaded = await loadStageFile(stageFile);
  if ('problem' in loaded) return { refused: `${stage}: ${loaded.problem}` };
  const [definition] = loaded.definitions;
  const step = definition?.kind === 'stage' ? asStep(definition) : definition;
  if (step === undefined || step.kind !== 'agent') {
    return { refused: `${stage} is not a single agent step: a comparison varies one agent step` };
  }

  const refusals: string[] = [];
  const calls: RecordedCall[] = [];
  const made = await workspace.commits?.({ runId: header.runId, runDir }, { baseSha });
  for (const line of chosen) {
    const resultFile = join(runDir, line.resultPath);
    const inDir = join(dirname(resultFile), 'in');
    const result = JSON.parse(readFileSync(resultFile, 'utf8')) as RecordedResult;
    const startedAt = String(result.startedAt ?? line.startedAt ?? '');
    const supplied = suppliedFrom(step, inDir);
    if (supplied !== undefined && 'patch' in supplied) {
      refusals.push(
        `${line.key}: its workspace had changed before the call (the recorded ${supplied.patch}.patch is not empty)`,
      );
      continue;
    }
    if (made === undefined) {
      refusals.push(`${line.key}: the workspace adapter can't say what the run committed`);
      continue;
    }
    const startMs = Date.parse(startedAt);
    if (Number.isNaN(startMs)) {
      refusals.push(`${line.key}: its start time can't be read, so what the run had committed before it is unknown`);
      continue;
    }
    // A commit's time is whole seconds: one in the call's own second may have come before it, so it counts.
    const startSecond = Math.floor(startMs / 1000) * 1000;
    const before = made.find((commit) => Date.parse(commit.committedAt) <= startSecond);
    if (before !== undefined) {
      refusals.push(
        `${line.key}: run ${header.runId} had committed to its workspace before this call (${short(before.sha)}, ${before.committedAt}), and a trial starts at the run's base, ${short(baseSha)}, which the call did not see`,
      );
      continue;
    }
    const usage = result.usage;
    calls.push({
      key: line.key,
      call: line.call,
      stageIndex: Number(line.resultPath.split('-')[0]),
      supplied: supplied ?? {},
      outcome: String(result.outcome),
      output: result.output,
      costUsd: usage?.costUsd ?? 0,
      ...(usage === undefined
        ? {}
        : {
            tokens: {
              input: usage.inputTokens ?? 0,
              cacheRead: usage.cacheReadTokens ?? 0,
              cacheWrite: usage.cacheWriteTokens ?? 0,
              output: usage.outputTokens ?? 0,
            },
          }),
      ...(typeof result.harness?.turns === 'number' ? { turns: result.harness.turns } : {}),
      ...(typeof result.durationMs === 'number' ? { durationMs: result.durationMs } : {}),
      ...(typeof result.harness?.model === 'string' ? { model: result.harness.model } : {}),
      startedAt,
      inDir,
      ...(Array.isArray(result.prompt?.conventions) ? { conventions: result.prompt.conventions.map(String) } : {}),
    });
  }
  if (refusals.length > 0) return { refused: refusals.join('\n') };
  const copy = workflowPackage.package?.dir;
  return { header, stageFile, step, calls, ...(copy === undefined ? {} : { workflowPackage: copy }) };
}
