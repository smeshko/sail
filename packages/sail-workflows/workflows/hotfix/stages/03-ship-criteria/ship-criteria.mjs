// Reads the branch's diff against origin/staging and prints the ShipCriteria: lib/ship-criteria.mjs's verdict on it.
// Exits 1 when a criterion is missed.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const lib = await import(pathToFileURL(join(process.env.SAIL_PACKAGE, 'lib', 'ship-criteria.mjs')).href);
const { isGateFile } = await import(
  pathToFileURL(join(dirname(process.env.SAIL_CONFIG), 'lib', 'gate-files.mjs')).href
);

// `--no-renames` lists a rename as a deletion and an addition, so each path counts; `-z` lists names unquoted.
const result = spawnSync('git', ['diff', '--numstat', '--no-renames', '-z', 'origin/staging...HEAD'], {
  encoding: 'utf8',
});
if (result.status !== 0) throw new Error(`git diff origin/staging...HEAD: ${result.stderr.trim()}`);
const verdict = lib.shipCheck(lib.parseNumstat(result.stdout), isGateFile);
console.log(JSON.stringify(verdict));
process.exit(verdict.ok ? 0 : 1);
