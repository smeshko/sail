// Prints the Focus of this run: the tracked files of the workspace, and `pickFocus` (../../focus.mjs) over them with
// the run id as its seed.
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { pickFocus } = await import(pathToFileURL(join(dirname(process.argv[1]), '..', '..', 'focus.mjs')).href);

const result = spawnSync('git', ['ls-files', '-z'], {
  cwd: process.env.WORKSPACE,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
});
if (result.status !== 0) throw new Error(`git ls-files: ${result.stderr.trim()}`);
const paths = result.stdout.split('\0').filter((name) => name !== '');
console.log(JSON.stringify(pickFocus(process.env.RUN_ID, paths)));
