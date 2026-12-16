// Reads the replay set, `.sail/replay/`: one folder per replay entry holding `entry.json`, `expected.json` and the
// recorded stage inputs in `in/`, and the replay cap beside them. Pure reads: a fault comes back as `{ problem }`
// naming the entry or file, never as a throw.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const SET_DIR = '.sail/replay';
export const CAP_FILE = 'cap.json';

const REQUIRED = ['stage', 'origin', 'workflow', 'kind', 'runId', 'key', 'call', 'commit', 'recorded'];

function readJson(path) {
  try {
    return { value: JSON.parse(readFileSync(path, 'utf8')) };
  } catch {
    return { bad: true };
  }
}

/** The entries of the set at `dir`, sorted by id, each with its `id` and `expected` result; or `{ problem }`. */
export function readSet(dir) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return { problem: `no replay set at ${dir}` };
  const ids = readdirSync(dir, { withFileTypes: true })
    .filter((item) => item.isDirectory())
    .map((item) => item.name)
    .sort();
  const entries = [];
  for (const id of ids) {
    const folder = join(dir, id);
    if (!existsSync(join(folder, 'entry.json'))) return { problem: `${id}: no entry.json` };
    const entry = readJson(join(folder, 'entry.json'));
    if (entry.bad || entry.value === null || typeof entry.value !== 'object')
      return { problem: `${id}: entry.json is not a JSON object` };
    for (const field of REQUIRED)
      if (entry.value[field] === undefined) return { problem: `${id}: entry.json has no ${field}` };
    if (entry.value.id !== undefined && entry.value.id !== id)
      return { problem: `${id}: entry.json id ${entry.value.id} is not the folder name` };
    if (!existsSync(join(folder, 'expected.json'))) return { problem: `${id}: no expected.json` };
    const expected = readJson(join(folder, 'expected.json'));
    if (expected.bad || typeof expected.value?.outcome !== 'string' || !('output' in expected.value))
      return { problem: `${id}: expected.json needs an outcome and an output` };
    const inDir = join(folder, 'in');
    if (!existsSync(inDir) || readdirSync(inDir).length === 0) return { problem: `${id}: in/ is empty` };
    entries.push({ ...entry.value, id, expected: expected.value });
  }
  return { entries };
}

/** The replay cap in `dir`'s `cap.json`: `{ maxUsd }`, or `{ problem }`. */
export function readCap(dir) {
  const path = join(dir, CAP_FILE);
  if (!existsSync(path)) return { problem: `no ${CAP_FILE} in ${dir}` };
  const cap = readJson(path);
  if (cap.bad) return { problem: `${CAP_FILE} is not JSON` };
  const { maxUsd } = cap.value ?? {};
  if (typeof maxUsd !== 'number' || !Number.isFinite(maxUsd) || maxUsd <= 0)
    return { problem: `${CAP_FILE} needs a positive maxUsd` };
  return { maxUsd };
}
