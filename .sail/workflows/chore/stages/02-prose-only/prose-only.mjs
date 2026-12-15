// Lists what the branch changed against origin/staging and prints the ProseOnly: every path, and those that are not
// prose (chore/prose.mjs). Exits 1 when any path is outside prose, or when nothing changed.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { isProse } = await import(pathToFileURL(join(dirname(process.argv[1]), '..', '..', 'prose.mjs')).href);

const result = spawnSync('git', ['diff', '--name-only', 'origin/staging...HEAD'], { encoding: 'utf8' });
if (result.status !== 0) throw new Error(`git diff origin/staging...HEAD: ${result.stderr.trim()}`);
const paths = result.stdout.split('\n').filter((line) => line !== '');
const outside = paths.filter((path) => !isProse(path));
const ok = outside.length === 0 && paths.length > 0;
console.log(JSON.stringify({ ok, paths, outside }));
process.exit(ok ? 0 : 1);
