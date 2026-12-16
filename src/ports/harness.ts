// The Harness port: runs an agent step's session, with permissions, a budget and a schema to submit against. It speaks
// sail's own events, and the agent kind stamps each one with the call's key. It never rejects: every failure, an abort
// included, is the `error` outcome (ADR-0008).

import type { CallEvent } from '../events/types';
import type { Effort, SystemMode } from '../sdk/steps';
import type { Budget, HarnessCapabilities, HarnessResult, Permissions, Usage } from './types';

type HarnessEventType =
  | 'harness:session_start'
  | 'harness:session_end'
  | 'agent:message'
  | 'agent:thinking'
  | 'tool:start'
  | 'tool:end'
  | 'permission:denied'
  | 'usage:update'
  | 'budget:warning'
  | 'budget:exceeded'
  | 'error:harness';

/** An event a harness emits, without the key: the agent kind stamps it. */
export type HarnessEvent = Extract<CallEvent, { type: HarnessEventType }>;

export interface HarnessRequest {
  /** The call's key, such as `spec#1` or `publish#1/describe`. */
  readonly key: string;
  readonly try: number;
  readonly prompt: string;
  /**
   * The repository's conventions as the engine rendered them, left out when the step has none. A harness puts it in
   * its session's system prompt, after its own static text, and never in the prompt it sends.
   */
  readonly conventions?: string;
  /**
   * The step's system file: static text for the session's system prompt, in place of the harness's own prompt
   * (`replace`) or after sail's text and the conventions (`append`). Left out when the step names none.
   */
  readonly system?: { readonly text: string; readonly mode: SystemMode };
  readonly cwd: string;
  /** The call's preamble (`STAGE_IN`, `STAGE_OUT` and `INPUT_*`) and its git ceiling, `GIT_CEILING_DIRECTORIES`. */
  readonly env: Readonly<Record<string, string>>;
  readonly model: string;
  /** The reasoning effort to run the session at. Left out, the harness's own default. */
  readonly effort?: Effort;
  readonly permissions: Permissions;
  readonly budget: Budget;
  /** The JSON Schema the agent submits its output against. */
  readonly outputSchema: Readonly<Record<string, unknown>>;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: HarnessEvent) => void;
  /**
   * Each message the provider sends, as it comes, for a recording. A harness that has none never calls it. Its throw
   * is ignored.
   */
  readonly onRaw?: (raw: unknown) => void;
  /** The session may be resumed by a later request, so the harness keeps what that needs. */
  readonly resumable?: true;
  /**
   * This request is the step's memory prompt, sent after the step ended `done`: it submits one memory entry or none, and
   * is no part of the step's own answer. A harness answers it as it answers any request.
   */
  readonly memoryPrompt?: true;
  /** Continue this session: `spent` is what it had spent before this request. */
  readonly resume?: { readonly sessionId: string; readonly spent: Usage };
}

export interface Harness {
  readonly name: string;
  /** Never rejects. */
  run(request: HarnessRequest): Promise<HarnessResult>;
  capabilities(): HarnessCapabilities;
  /** Discards what a resumable session kept. Never rejects. */
  forget?(session: { readonly sessionId: string; readonly cwd: string }): Promise<void>;
}
