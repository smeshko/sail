// The sessions a run keeps in memory for a loop's later pass to resume. One keeper lives for one process's `drive()`:
// a new process has none, so a resume of the run, a seeded run and a watcher's resume all start fresh sessions. A kept
// session is the key of the call that made it, and its shape says what the session was made with, so a pass whose step
// changed in any of those starts fresh instead.
import { createHash } from 'node:crypto';
import type { Harness } from '../ports/harness';
import type { Permissions, Usage } from '../ports/types';
import type { Effort, SystemMode } from '../sdk/steps';

/** What a session's shape is made of: whatever a resumed session would keep from the step it was started with. */
export interface ShapeInput {
  readonly harness: string;
  readonly model: string;
  readonly effort?: Effort | undefined;
  readonly permissions: Permissions;
  /** The conventions as the engine rendered them. */
  readonly conventions?: string | undefined;
  readonly system?: { readonly text: string; readonly mode: SystemMode } | undefined;
}

/** A hash of everything in `input`, in a fixed order. */
export function sessionShape(input: ShapeInput): string {
  const parts = [
    input.harness,
    input.model,
    input.effort ?? '',
    JSON.stringify(input.permissions),
    input.conventions ?? '',
    input.system === undefined ? '' : `${input.system.mode}\n${input.system.text}`,
  ];
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

/** One kept session: what resuming it needs, and what it had spent in all. */
export interface KeptSession {
  readonly sessionId: string;
  readonly shape: string;
  /** What the session spent over every pass, which a resumed request is told so the harness reports its own. */
  readonly spent: Usage;
  /** The harness that made it, which forgets it. */
  readonly harness: Harness;
  readonly cwd: string;
}

export interface SessionKeeper {
  /** The session the call `key` left, if it is kept. */
  kept(key: string): KeptSession | undefined;
  keep(key: string, session: KeptSession): void;
  drop(key: string): void;
  all(): [string, KeptSession][];
}

export function createSessionKeeper(): SessionKeeper {
  const sessions = new Map<string, KeptSession>();
  return {
    kept: (key) => sessions.get(key),
    keep: (key, session) => void sessions.set(key, session),
    drop: (key) => void sessions.delete(key),
    all: () => [...sessions.entries()],
  };
}

/** The sum of two sessions' spend. */
export function addUsage(a: Usage, b: Usage): Usage {
  const sum: Usage = { costUsd: a.costUsd + b.costUsd };
  for (const key of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens'] as const) {
    if (a[key] !== undefined || b[key] !== undefined) sum[key] = (a[key] ?? 0) + (b[key] ?? 0);
  }
  return sum;
}
