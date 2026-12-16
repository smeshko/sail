// Reads the verdicts file, computes the verdicts this run's judgments leave and writes the file. A write that fails
// prints `written: false` with the reason and still exits 0: the file is a cache. Prints the Remembered.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { nextVerdicts, readVerdicts, verdictsFile, writeVerdicts } = await import(
  pathToFileURL(join(dirname(process.env.SAIL_CONFIG), 'workflows', 'dependency-watch', 'verdicts.mjs')).href
);

const read = (name) => JSON.parse(readFileSync(process.env[name], 'utf8'));
const { fixes: audited } = read('INPUT_AUDITED');
const { fixes: judged } = read('INPUT_FIXES');
const { judgments } = read('INPUT_REACH');

const file = verdictsFile(process.env.SAIL_CONFIG);
const now = Date.now();
const next = nextVerdicts(readVerdicts(file).verdicts, { audited, judged, judgments, now, runId: process.env.RUN_ID });
const runId = process.env.RUN_ID;
const remembered = [
  ...new Set(
    next
      .filter((entry) => entry.runId === runId && entry.judgedAt === new Date(now).toISOString())
      .map((entry) => entry.package),
  ),
];
let written = true;
let error = null;
try {
  writeVerdicts(file, next);
} catch (failure) {
  written = false;
  error = String(failure?.message ?? failure);
}
console.log(JSON.stringify({ remembered: written ? remembered : [], written, error }));
