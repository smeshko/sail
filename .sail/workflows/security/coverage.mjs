// The security workflow's pure pieces, with no import-time side effect: the cookbook's classes, the areas of the code,
// and the coverage record that rotates them. Plain JavaScript, so the stage scripts and the tests import it by path.
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** The areas one run checks. */
export const AREAS_PER_RUN = 2;

/** Top-level directories that are no area: tests, generated declarations and design docs. */
const NOT_AREAS = new Set(['test', 'types', 'docs']);

const emptyRecord = () => ({ version: 1, runs: 0, areas: {} });

/**
 * The classes of a cookbook: each `## <id>: <title>` section with a `### Find` and a `### Fix` part. Throws on a
 * cookbook with no class, or a section missing a part, naming the section.
 */
export function parseCookbook(text) {
  const classes = [];
  for (const section of text.split(/^## /m).slice(1)) {
    const [heading = '', ...rest] = section.split('\n');
    const match = /^([a-z0-9-]+):\s*(.+)$/.exec(heading.trim());
    if (match === null) throw new Error(`the cookbook's section "${heading.trim()}" is not "<id>: <title>"`);
    const [, id, title] = match;
    const parts = {};
    for (const part of rest.join('\n').split(/^### /m).slice(1)) {
      const [name = '', ...body] = part.split('\n');
      parts[name.trim().toLowerCase()] = body.join('\n').trim();
    }
    for (const name of ['find', 'fix'])
      if (!parts[name])
        throw new Error(`the cookbook's section "${id}" has no "### ${name === 'find' ? 'Find' : 'Fix'}" part`);
    classes.push({ id, title: title.trim(), find: parts.find, fix: parts.fix });
  }
  if (classes.length === 0) throw new Error('the cookbook holds no class');
  return classes;
}

/** The sorted areas of tracked paths: each directory under `src/`, and every other top-level directory but the excluded. */
export function areasOf(paths) {
  const areas = new Set();
  for (const path of paths) {
    const parts = path.split('/');
    if (parts.length < 2) continue;
    const [top, second] = parts;
    if (top === 'src') {
      if (parts.length > 2) areas.add(`src/${second}`);
    } else if (!NOT_AREAS.has(top)) areas.add(top);
  }
  return [...areas].sort();
}

/** The record at `path`, or the empty one when the file is missing, unparsable, of another version or misshapen. */
export function readRecord(path) {
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    const areas = record?.areas;
    if (
      record?.version !== 1 ||
      !Number.isInteger(record.runs) ||
      areas === null ||
      typeof areas !== 'object' ||
      Array.isArray(areas) ||
      !Object.values(areas).every((each) => Number.isInteger(each))
    )
      return emptyRecord();
    return { version: 1, runs: record.runs, areas: { ...areas } };
  } catch {
    return emptyRecord();
  }
}

/** The first `count` areas, least recently covered first: an area not in the record counts 0, ties by name. */
export function pickAreas(areas, record, count) {
  const last = (area) => record.areas[area] ?? 0;
  return [...areas].sort((a, b) => last(a) - last(b) || (a < b ? -1 : a > b ? 1 : 0)).slice(0, count);
}

/** The record after a run that covered `areas`: one more run, each area set to it, areas not in `known` left out. */
export function recorded(record, areas, known) {
  const runs = record.runs + 1;
  const kept = Object.entries(record.areas).filter(([area]) => known === undefined || known.includes(area));
  return {
    version: 1,
    runs,
    areas: { ...Object.fromEntries(kept), ...Object.fromEntries(areas.map((area) => [area, runs])) },
  };
}

/** Writes the record through a temporary file and a rename, so a reader never sees half of it. */
export function writeRecord(path, record) {
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  writeFileSync(temporary, `${JSON.stringify(record)}\n`);
  renameSync(temporary, path);
}

/** `<clone>/.sail-runs/security-coverage.json`: beside the ancestor of `stageOut` named `runId`, or none without one. */
export function recordPath(stageOut, runId) {
  let at = stageOut;
  while (dirname(at) !== at) {
    if (basename(at) === runId) return join(dirname(at), 'security-coverage.json');
    at = dirname(at);
  }
  return undefined;
}
