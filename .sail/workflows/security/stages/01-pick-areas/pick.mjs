// Prints the Picked of this run: the cookbook's classes, the areas of the tracked files in the workspace, and the
// AREAS_PER_RUN least recently covered of them by the coverage record. A cookbook error exits 1.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { AREAS_PER_RUN, areasOf, parseCookbook, pickAreas, readRecord, recordPath } = await import(
  pathToFileURL(join(dirname(process.argv[1]), '..', '..', 'coverage.mjs')).href
);

let classes;
try {
  classes = parseCookbook(
    readFileSync(join(dirname(process.env.SAIL_CONFIG), 'workflows', 'security', 'cookbook.md'), 'utf8'),
  );
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}

const result = spawnSync('git', ['ls-files', '-z'], {
  cwd: process.env.WORKSPACE,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
if (result.status !== 0) throw new Error(`git ls-files: ${result.stderr.trim()}`);
const known = areasOf(result.stdout.split('\0').filter((name) => name !== ''));

const path = recordPath(process.env.STAGE_OUT, process.env.RUN_ID);
const record = path === undefined ? { version: 1, runs: 0, areas: {} } : readRecord(path);
console.log(JSON.stringify({ areas: pickAreas(known, record, AREAS_PER_RUN), known, classes }));
