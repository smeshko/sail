// Reads what the pull request's head changes against its current base and prints the report: the ship criteria's verdict
// on it (lib/ship-criteria.mjs). Exits 1 when a criterion is missed. The rule comes from the run's own copy of the package, and the
// gate files from its own `.sail/lib`, beside `$SAIL_CONFIG`, never from the pull request's editable workspace.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gitOut, resolveBase } from '../../pr-range.mjs';

const lib = await import(pathToFileURL(join(process.env.SAIL_PACKAGE, 'lib', 'ship-criteria.mjs')).href);
const repository = await import(pathToFileURL(join(process.env.SAIL_PACKAGE, 'lib', 'repository.mjs')).href);
const { isGateFile } = await repository.gateFiles();

const pr = JSON.parse(readFileSync(process.env.INPUT_PR, 'utf8'));
const headSha = readFileSync(process.env.INPUT_HEADSHA, 'utf8').trim();
const base = resolveBase(pr.number);
// `--no-renames` lists a rename as a deletion and an addition, so each path counts; `-z` lists names unquoted.
const numstat = gitOut(
  ['diff', '--numstat', '--no-renames', '-z', `${base}...${headSha}`],
  'diffing the pull request failed',
);
const verdict = lib.shipCheck(lib.parseNumstat(numstat), isGateFile, repository.shipExcluded(lib.EXCLUDED));
console.log(JSON.stringify(verdict));
process.exit(verdict.ok ? 0 : 1);
