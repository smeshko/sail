// The machine-wide usage-limit hold store, kept in `<machine dir>/holds/`, and the harness key it is keyed by. It lives
// in the engine because a run's engine writes a hold and reads the holds when a call hits the usage limit and has a
// backup; `src/watch/holds.ts` re-exports it for the watcher, the CLI and the dashboard.
//
// Two files per key, each named by `encodeURIComponent(key)`, written whole by a temp file and a rename:
// - `<key>.json`: `{ until, reason, runId, repository, at }`, a hold. A write keeps the later `until`.
// - `<key>.released.json`: `{ at }`, a release. A run suspended before `at` goes on at once.
// A key is a harness key (`claude-code`) or a model key (`claude-code:claude-fable-5-2`), which a limit that names one
// model holds. A model key's hold records its `model`, since account keys hold colons too (`fake:second`) and a model
// key can't be parsed back. A target is held while either key is, and releasing a harness key releases its model keys.
// A missing or unreadable file counts as absent.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ProjectConfig } from './config';

/** A usage-limit hold on one harness key. */
export interface MachineHold {
  /** ISO 8601, UTC: when the limit lets go. */
  until: string;
  reason: string;
  runId: string;
  /** The registry entry whose watcher found the limit. */
  repository: string;
  /** ISO 8601, UTC: when the hold was last written. */
  at: string;
  /** On a model key's hold: the model it holds. */
  model?: string;
}

/** A model on a harness: what a call runs on, and what a limit may hold. */
export interface HoldTarget {
  /** The harness key. */
  key: string;
  model: string;
}

/** The key a usage limit that names one model holds: `<harness key>:<model>`. */
export const modelKey = (key: string, model: string): string => `${key}:${model}`;

/** Where the holds live, in `machine`. */
export function holdsDir(machine: string): string {
  return join(machine, 'holds');
}

const holdPath = (machine: string, key: string) => join(holdsDir(machine), `${encodeURIComponent(key)}.json`);
const releasePath = (machine: string, key: string) =>
  join(holdsDir(machine), `${encodeURIComponent(key)}.released.json`);

/** How long a usage limit with no reset time holds its key: 15 minutes. */
export const USAGE_LIMIT_BACKOFF_MS = 15 * 60_000;

/**
 * The key of the adapter `use`, with the provider of `model` for pi and the `account` of a fake harness, so two fake
 * harnesses stand for two accounts.
 */
export function keyOf(use: string, model: string | undefined, account?: unknown): string {
  if (use === 'fake') return typeof account === 'string' && account !== '' ? `fake:${account}` : use;
  if (use !== 'pi') return use;
  const provider = model?.split('/')[0];
  return provider === undefined || provider === '' || !model?.includes('/') ? use : `pi:${provider}`;
}

/**
 * The harness key of `model` on the named harness `harness`, or on the default one when `harness` is undefined or
 * `adapters.harnesses` doesn't define it.
 */
export function harnessKey(adapters: ProjectConfig['adapters'], harness: string | undefined, model: string): string {
  const adapter = (harness === undefined ? undefined : adapters.harnesses?.[harness]) ?? adapters.harness;
  return keyOf(adapter.use, model, adapter.account);
}

function readJson(path: string): Record<string, unknown> | undefined {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    return typeof data === 'object' && data !== null ? data : undefined;
  } catch {
    return undefined;
  }
}

function writeAtomic(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(temp, path);
}

/** The hold on `key`, or undefined when there is none. */
export function readHold(machine: string, key: string): MachineHold | undefined {
  const data = readJson(holdPath(machine, key));
  if (
    data === undefined ||
    typeof data.until !== 'string' ||
    Number.isNaN(Date.parse(data.until)) ||
    typeof data.reason !== 'string' ||
    typeof data.runId !== 'string' ||
    typeof data.repository !== 'string' ||
    typeof data.at !== 'string'
  ) {
    return undefined;
  }
  if (data.model !== undefined && typeof data.model !== 'string') return undefined;
  return data as unknown as MachineHold;
}

/**
 * Holds `key` until `hold.until`, or until the later `until` a hold already there names. A hold read at `since` (epoch
 * ms), when the key was released after it, writes nothing, so a release is never put back.
 */
export function writeHold(
  machine: string,
  key: string,
  hold: Pick<MachineHold, 'until' | 'reason' | 'runId' | 'repository' | 'model'>,
  now: Date = new Date(),
  since?: number,
): void {
  if (since !== undefined && (releasedAt(machine, key) ?? Number.NEGATIVE_INFINITY) > since) return;
  const existing = readHold(machine, key);
  if (existing !== undefined && Date.parse(existing.until) >= Date.parse(hold.until)) return;
  writeAtomic(holdPath(machine, key), { ...hold, at: now.toISOString() });
}

/** The holds on `keys` that last past `now`, each with its key. */
export function activeHolds(machine: string, keys: readonly string[], now: Date): { key: string; hold: MachineHold }[] {
  return keys.flatMap((key) => {
    const hold = readHold(machine, key);
    return hold !== undefined && Date.parse(hold.until) > now.getTime() ? [{ key, hold }] : [];
  });
}

/** The later-ending active hold on the target's harness key or its model key, with its key, or undefined. */
export function targetHold(
  machine: string,
  target: HoldTarget,
  now: Date,
): { key: string; hold: MachineHold } | undefined {
  const held = activeHolds(machine, [target.key, modelKey(target.key, target.model)], now);
  return held.sort((a, b) => Date.parse(b.hold.until) - Date.parse(a.hold.until))[0];
}

/**
 * Records the release at `now`, then removes the hold on `key` and each hold on one of its model keys. True when a
 * hold was there.
 */
export function releaseHold(machine: string, key: string, now: Date): boolean {
  let held = existsSync(holdPath(machine, key));
  writeAtomic(releasePath(machine, key), { at: now.toISOString() });
  rmSync(holdPath(machine, key), { force: true });
  let names: string[] = [];
  try {
    names = readdirSync(holdsDir(machine));
  } catch {}
  for (const name of names) {
    if (!name.endsWith('.json') || name.endsWith('.released.json')) continue;
    const modelHeld = readJson(join(holdsDir(machine), name));
    const model = modelHeld?.model;
    if (typeof model !== 'string' || `${encodeURIComponent(modelKey(key, model))}.json` !== name) continue;
    const under = modelKey(key, model);
    writeAtomic(releasePath(machine, under), { at: now.toISOString() });
    rmSync(holdPath(machine, under), { force: true });
    held = true;
  }
  return held;
}

/** When `key` was last released, in epoch ms. */
export function releasedAt(machine: string, key: string): number | undefined {
  const at = readJson(releasePath(machine, key))?.at;
  const ms = typeof at === 'string' ? Date.parse(at) : Number.NaN;
  return Number.isNaN(ms) ? undefined : ms;
}

/** What a release answers: whether a hold was there. The CLI prints it after its prefix, the dashboard answers it as its message. */
export function releasedLine(key: string, held: boolean): string {
  return held
    ? `released the usage-limit hold on ${key}`
    : `no usage-limit hold on ${key}; its held runs resume on the next tick`;
}
