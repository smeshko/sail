// Reads the branch's diff against the base branch (origin/staging, or the bound `baseBranch`) and prints the
// ShipCriteria: lib/ship-criteria.mjs's verdict on it. Exits 1 when a criterion is missed.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const lib = await import(pathToFileURL(join(process.env.SAIL_PACKAGE, 'lib', 'ship-criteria.mjs')).href);
const repository = await import(pathToFileURL(join(process.env.SAIL_PACKAGE, 'lib', 'repository.mjs')).href);
const { isGateFile } = await repository.gateFiles();
const range = `origin/${repository.baseBranch()}...HEAD`;

// `--no-renames` lists a rename as a deletion and an addition, so each path counts; `-z` lists names unquoted.
const result = spawnSync('git', ['diff', '--numstat', '--no-renames', '-z', range], {
  encoding: 'utf8',
});
if (result.status !== 0) throw new Error(`git diff ${range}: ${result.stderr.trim()}`);
const verdict = lib.shipCheck(lib.parseNumstat(result.stdout), isGateFile, repository.shipExcluded(lib.EXCLUDED));
console.log(JSON.stringify(verdict));
process.exit(verdict.ok ? 0 : 1);
