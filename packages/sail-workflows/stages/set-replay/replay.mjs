// Scores the replay set under the run's own definition and under it with the changed files laid over it, and prints the
// Replayed value. Everything the replay loads comes from the run's own `.sail/` beside `$SAIL_CONFIG`, the run's own copy
// of its workflow package, `$SAIL_PACKAGE`, laid at the path the config names, and from sail's own package, the one whose `bin/sail` the engine puts on a script step's PATH: the scoring command, the engine it imports
// and its dependencies. The pull request contributes only the named files, read from its head with `git show`, and
// nothing of the workspace is run. Any failure ends as a replay that is not clean.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

const sailDir = dirname(process.env.SAIL_CONFIG);
const lib = join(process.env.SAIL_PACKAGE, 'lib');
const { replayOutcome, notClean } = await import(join(lib, 'review', 'replay.mjs'));
const { layDefinition } = await import(join(process.env.SAIL_PACKAGE, 'stages', 'set-replay', 'definition.mjs'));
const limits = JSON.parse(readFileSync(join(lib, 'review', 'replay-limits.json'), 'utf8'));
const { paths } = JSON.parse(readFileSync(process.env.INPUT_CHANGES, 'utf8'));
const tmp = process.env.TMPDIR ?? '/tmp';
const bun = process.env.SAIL_BUN ?? 'bun';

/** sail's own package root: the parent of the first `bin/` on the PATH holding `sail`. A relative entry, which would
 * resolve in the workspace, is passed over. */
function sailRoot() {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (!isAbsolute(dir) || !existsSync(join(dir, 'sail'))) continue;
    return dirname(dirname(realpathSync(join(dir, 'sail'))));
  }
  return null;
}
const sailPackage = sailRoot();
const override = process.env.SAIL_REPLAY_SET || null;
const command = override ?? (sailPackage === null ? null : join(sailPackage, 'scripts', 'replay-set.ts'));

function git(...args) {
  return spawnSync('git', args, { encoding: 'utf8' });
}

/** The workflow package's path in the repository, as the config names it, ending in `/`. */
function packagePath() {
  const named = /^workflowPackage:\s*\{\s*path:\s*([^,\s}]+)/m.exec(readFileSync(process.env.SAIL_CONFIG, 'utf8'));
  return `${(named?.[1] ?? 'packages/sail-workflows').replace(/\/+$/, '')}/`;
}
/** The folders a definition is laid from: the run's own `.sail/` and its copy of the workflow package. */
const sources = { '.sail/': sailDir, [packagePath()]: process.env.SAIL_PACKAGE };

/** A repository root holding `definition` as its `.sail/` and its workflow package, with the workspace's objects, so the set's commits resolve,
 * and sail's own package files, never the workspace's. */
function rootOf(name, definition, cap) {
  const root = join(tmp, name);
  mkdirSync(root, { recursive: true });
  git('-C', root, 'init', '-q');
  const objects = git('rev-parse', '--path-format=absolute', '--git-path', 'objects').stdout.trim();
  mkdirSync(join(root, '.git', 'objects', 'info'), { recursive: true });
  writeFileSync(join(root, '.git', 'objects', 'info', 'alternates'), `${objects}\n`);
  for (const entry of ['package.json', 'tsconfig.json', 'node_modules', 'bun.lock', 'scripts'])
    if (sailPackage !== null && existsSync(join(sailPackage, entry)))
      symlinkSync(join(sailPackage, entry), join(root, entry));
  definition(root);
  const capFile = join(root, '.sail', 'replay', 'cap.json');
  if (existsSync(capFile)) {
    const own = JSON.parse(readFileSync(capFile, 'utf8'));
    writeFileSync(capFile, JSON.stringify({ ...own, maxUsd: Math.min(own.maxUsd, cap) }));
  }
  return root;
}

/**
 * The one function that runs the scoring command (`bun scripts/replay-set.ts`) in `at`: its three score lines and the
 * dollars of its trials, or a throw with its message when it ends not clean.
 */
function score(at) {
  if (command === null) throw new Error('there is no sail on the PATH to take the scoring command from');
  if (!existsSync(command)) throw new Error(`the scoring command ${command} is missing`);
  const ran = spawnSync(bun, [command], { cwd: at, encoding: 'utf8', env: process.env });
  const lines = (ran.stdout ?? '').split('\n').filter(Boolean);
  if (ran.status !== 0 || lines.at(-1) !== 'replay: clean') {
    const last = lines.filter((line) => line.startsWith('replay: not clean')).at(-1);
    throw new Error(last ?? `the scoring command exited ${ran.status}: ${(ran.stderr ?? '').trim().slice(0, 300)}`);
  }
  const fraction = (label) => {
    const found = lines.map((line) => line.match(new RegExp(`^${label} (\\d+)/(\\d+) `))).find(Boolean);
    if (!found) throw new Error(`the scoring command printed no ${label} line`);
    return Number(found[2]) === 0 ? 0 : Number(found[1]) / Number(found[2]);
  };
  const perRun = lines.map((line) => line.match(/^\$ per run \$([\d.]+) /)).find(Boolean);
  if (!perRun) throw new Error('the scoring command printed no $ per run line');
  const spentUsd = lines
    .map((line) => line.match(/^\S+ \S+ \$([\d.]+) (?:agrees|differs)$/))
    .filter(Boolean)
    .reduce((sum, found) => sum + Number(found[1]), 0);
  return { agreement: fraction('agreement'), passRate: fraction('pass rate'), costPerRun: Number(perRun[1]), spentUsd };
}

function main() {
  const read = (path) => {
    const shown = git('show', `HEAD:${path}`);
    return shown.status === 0 ? shown.stdout : null;
  };
  const baseRoot = rootOf('replay-base', (out) => layDefinition(sources, [], read, out), limits.capUsd);
  const base = score(baseRoot);
  const left = Math.max(0, limits.capUsd - base.spentUsd);
  const changedRoot = rootOf('replay-changed', (out) => layDefinition(sources, paths, read, out), left);
  const changed = score(changedRoot);
  return replayOutcome({ paths, base, changed, limits });
}

let outcome;
try {
  outcome = main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  outcome = notClean(paths, limits, message);
}
console.log(JSON.stringify(outcome));
