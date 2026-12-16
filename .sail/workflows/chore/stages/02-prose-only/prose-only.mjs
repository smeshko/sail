// Lists what the branch changed against origin/staging and prints the ProseOnly: every path, and those that are not
// prose (lib/prose.mjs). Exits 1 when any path is outside prose, or when nothing changed.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { isProse } = await import(pathToFileURL(join(dirname(process.env.SAIL_CONFIG), 'lib', 'prose.mjs')).href);

// `--no-renames` lists a rename's source as well as its destination, so moving a file out of an excluded folder is not
// prose; `-z` lists every name unquoted, NUL-separated, so a non-ASCII name reads as it is.
const result = spawnSync('git', ['diff', '--name-only', '--no-renames', '-z', 'origin/staging...HEAD'], {
  encoding: 'utf8',
});
if (result.status !== 0) throw new Error(`git diff origin/staging...HEAD: ${result.stderr.trim()}`);
const paths = result.stdout.split('\0').filter((name) => name !== '');
const outside = paths.filter((path) => !isProse(path));
const ok = outside.length === 0 && paths.length > 0;
console.log(JSON.stringify({ ok, paths, outside }));
process.exit(ok ? 0 : 1);
