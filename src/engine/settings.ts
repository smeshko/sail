// A workflow's settings: `settings.json` in its folder, checked against the schema the workflow declares as `settings`.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Workflow } from '../sdk/index';

export const SETTINGS_FILE = 'settings.json';

export interface ReadSettings {
  /** The schema's parsed value, defaults applied. Absent when the workflow declares no settings. */
  settings?: Record<string, unknown>;
  /** The absolute `settings.json`, when there is one. */
  file?: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Reads and checks `<dir>/settings.json` for `workflow`. It is refused, with the file, when
 * the file isn't JSON or a JSON object, breaks the schema, is missing while the workflow declares `settings`, or is
 * there while it declares none.
 */
export function readSettings(
  dir: string,
  workflow: Pick<Workflow, 'settings'>,
): ReadSettings | { refused: string; file: string } {
  const file = join(dir, SETTINGS_FILE);
  const present = existsSync(file);
  if (workflow.settings === undefined) {
    return present ? { file, refused: 'the workflow declares no settings, so nothing reads this file' } : {};
  }
  if (!present) return { file, refused: 'the workflow declares settings, and this file is missing' };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    return { file, refused: `not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (!isObject(raw)) return { file, refused: 'must hold a JSON object' };
  const parsed = workflow.settings.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`);
    return { file, refused: `breaks the workflow's settings schema: ${issues.join('; ')}` };
  }
  if (!isObject(parsed.data)) return { file, refused: 'the settings schema must give a JSON object' };
  // The run header keeps the value as JSON and a resume reads it back from there, so a value JSON would change (a
  // Date, a Map, a bigint) would reach the workflow as one thing on the first start and another on a resume.
  const kept = jsonRoundTrip(parsed.data);
  if (kept === undefined || !Bun.deepEquals(kept, parsed.data)) {
    return { file, refused: 'the settings schema must give plain JSON, which the run header keeps as it is' };
  }
  return { settings: kept, file };
}

function jsonRoundTrip(value: Record<string, unknown>): Record<string, unknown> | undefined {
  try {
    return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
