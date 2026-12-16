// Lists what the pull request's head changes against its current base and prints the report: every path, and those that
// are not prose. Exits 1 when any path is outside prose. The rule comes from the run's own `.sail/lib`, beside
// `$SAIL_CONFIG`, never from the pull request's editable workspace.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gitOut, resolveBase } from '../../pr-range.mjs';

const { isProse } = await import(pathToFileURL(join(dirname(process.env.SAIL_CONFIG), 'lib', 'prose.mjs')).href);

const pr = JSON.parse(readFileSync(process.env.INPUT_PR, 'utf8'));
const headSha = readFileSync(process.env.INPUT_HEADSHA, 'utf8').trim();
const base = resolveBase(pr.number);
// `--no-renames` lists a rename's source as well as its destination, so moving a file out of an excluded folder is not
// prose; `-z` lists every name unquoted, NUL-separated, so a non-ASCII name reads as it is.
const diffed = gitOut(
  ['diff', '-z', '--name-only', '--no-renames', `${base}...${headSha}`],
  'diffing the pull request failed',
);
const paths = diffed.split('\0').filter((name) => name !== '');
const outside = paths.filter((path) => !isProse(path));
const ok = outside.length === 0;
console.log(JSON.stringify({ ok, paths, outside }));
process.exit(ok ? 0 : 1);
