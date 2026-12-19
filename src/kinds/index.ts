// Step kinds: how the engine runs a step of one kind and checks its contract. `StepKind` is the extension point, and
// `script` and `agent` are its implementations.
import type { PreparedBindings } from '../engine/bindings';
import type { CallPaths } from '../engine/call-dir';
import type { Clock } from '../engine/clock';
import type { Port } from '../engine/config';
import type { ContractError, FileEntry } from '../engine/contract';
import type { Redactor } from '../engine/redact';
import type { CallEmit } from '../events/types';
import type { Env } from '../ports/adapter';
import type { Harness } from '../ports/harness';
import type { Usage } from '../ports/types';
import type { Effort, Step } from '../sdk/steps';
import { agentKind } from './agent';
import { scriptKind } from './script';

/** What one try of an agent step runs on: the harness and model its caller resolved, and what its call prepared. */
export interface AgentTry {
  harness: Harness;
  /** The model id the step's alias resolved to. */
  model: string;
  /** The try runs on a backup of the step's model alias, which its result records. */
  backup?: true;
  /** The effort the step runs at, sent to the harness. Left out, the harness's default. */
  effort?: Effort;
  /** The call's bindings, parsed once: the prompt's values come from them. */
  bindings: PreparedBindings;
  /** `project.yaml`'s `conventions`. Left out, the defaults are appended. */
  conventions?: readonly string[];
  /** The call's `conventions` option: it replaces the step's own list and `conventions` for this call. */
  callConventions?: readonly string[];
  /** 1, or 2 for the try that corrects a completed validation failure. Interruptions don't advance it. */
  validationTry: 1 | 2;
  /** The messages of the validation failure this try corrects, appended to its prompt as they are. */
  feedback?: readonly string[];
  /** The call may be resumed by a later pass: the harness keeps its session. Sent only for a step with a `resumePrompt`. */
  resumable?: true;
  /**
   * The session of `from`, the previous pass's call, which this try may continue: its id, what it had spent and its
   * shape. The try resumes only when it is a first try of a step with a `resumePrompt` and its shape is the same.
   */
  resume?: { from: string; sessionId: string; spent: Usage; shape: string };
}

/** Everything a kind needs to run one step of one call. Paths are absolute. */
export interface StepContext {
  redact?: Redactor;
  runId: string;
  runDir: string;
  stage: string;
  call: number;
  /**
   * The key the step's events, its harness request and its port events are stamped with: the call's, or a step's of a
   * multi-step call. `<stage>#<call>` when left out.
   */
  key?: string;
  /** The call's try, 1 unless an earlier try was interrupted. */
  try: number;
  /** The directory of the `stage.ts` that declared the step: its `run` and `prompt` are relative to it. */
  stageDir: string;
  /** Where the step runs: the run's workspace. */
  workspace: string;
  /** The step runs in the clone itself, not a run's workspace, so it keeps a git hook's repository variables. */
  inClone?: boolean;
  /** The environment the step's own is picked from; process.env when left out. */
  env?: Env;
  /** The credentials sail filled from their sources: a script step is given those it requires, over `env`. */
  credentials?: Readonly<Record<string, string>>;
  portVariables?: (port: Port) => Promise<readonly string[] | { problem: string }>;
  /** The directory that holds `.sail/`: every path a result or an event records is relative to it. */
  root: string;
  /** The run's branch, which the step pushes. Empty for a stage run in isolation, which no run owns. */
  branch: string;
  /** `project.yaml`. */
  config: string;
  /** The run's copy of its workflow package, `$SAIL_PACKAGE`; left out when the run names none. */
  workflowPackage?: string;
  paths: CallPaths;
  /** The `INPUT_<NAME>` variables, pointing into `$STAGE_IN`. */
  inputs: Record<string, string>;
  signal?: AbortSignal;
  /** Between SIGTERM and SIGKILL when the step is stopped. */
  graceMs?: number;
  /** Where exclusive slots live and how often a waiting step looks again; `$SAIL_HOME/slots`, or `~/.sail/slots`, and 1000 ms when left out. */
  slots?: { dir?: string; pollMs?: number };
  /** Where the step's events go. The call stamps each with its key. */
  emit?: CallEmit;
  /** What an agent step runs on. A script step takes none. */
  agent?: AgentTry;
  /** The run's clock, for a time the step records. Never for a wait: a timeout measures real time. */
  clock?: Clock;
}

/** How a step ended. `record` holds the kind's own `result.json` fields, such as a script's `exit`, `command` and `env`. */
export interface StepRun {
  outcome: string;
  output: unknown;
  files: Record<string, FileEntry>;
  /** Every contract problem found. Non-empty exactly when the outcome is `error`. */
  errors: ContractError[];
  record: Record<string, unknown>;
  /** The session a done agent step left, which its call may keep. Never written to `result.json`. */
  session?: { sessionId: string; shape: string };
}

export interface StepKind<S extends Step> {
  readonly kind: S['kind'];
  /** What is wrong with the step's declaration itself, found before anything runs. */
  problems(step: S): string[];
  run(step: S, context: StepContext): Promise<StepRun>;
}

/** Every step kind the engine runs, by `kind`. */
export const KINDS = { script: scriptKind, agent: agentKind };
