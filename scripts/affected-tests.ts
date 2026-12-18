// Selects the tests a branch affects, for the pre-push hook's narrow gate (`bun run gate`). The full `bun run verify`
// stays CI's check. A branch's changes are every file that differs from its merge-base with the base branch, committed
// or not, plus untracked files. Each change selects its nearest tests: a changed test file selects itself, and any
// other file the tests that reach it through imports or through a path they name, such as
// `join(dir, '..', 'fixtures', 'runs')` or the CLI they spawn, at the fewest steps that reach any. The tests further
// out, which reach it only through the modules between, are left to CI.
//
// A change under sail's own `.sail/` or its workflow package, `packages/sail-workflows/`, laid out like it, takes a union
// instead, since the nearest unit test would hide the run tests behind it: a file under `workflows/<name>/` of either
// selects the tests that run workflow `<name>`; one under `stages/` or `lib/` selects those of the workflows that reach
// it, through imports and lib names read from the two folders themselves; each also selects the tests that import it or
// name it by its path from its folder (its unit test, which under test/sail/ may name it from a constant holding the
// folder). A `.md` selects none, and any other file (`project.yaml`,
// `fake/`, `memory/`) its direct tests and the `sail check` test, leaving the other tests that copy `.sail/` to CI's
// verify, which the selection records and `describe` names. A test runs workflow `<name>`
// when its helper closure copies `.sail/` (OWN_COPY) and names `'--workflow', '<name>'`. One that copies it and names
// `'check', '--list'` runs `sail check` on all of it, so any change but a `.md` selects it.
//
//   bun scripts/affected-tests.ts           runs the selected tests, or every test when it can't narrow
//   bun scripts/affected-tests.ts --list    prints the selection, one test file per line
//   --base <ref>                            the base branch, `origin/staging` by default
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize } from 'node:path';
import { fullSuiteAllowed } from './full-suite';

const checkout = join(import.meta.dir, '..');

/** Changes that reach every test: the toolchain, the test launcher and preload, and the coverage census. */
export const EVERYTHING = [
  'package.json',
  'bun.lock',
  'bunfig.toml',
  'tsconfig.json',
  'scripts/test.ts',
  'test/setup.ts',
  'test/coverage-census.test.ts',
];

/**
 * Changes no test reads: prose, CI and hook config, the linter's config, which `bun run lint` checks, and the prompts
 * and templates under sail's own `.sail/`, which agents read. The tests' repositories live under test/fixtures/.
 */
const UNTESTED = [
  /^docs\//,
  /^\.sail\/.*\.md$/,
  /^packages\/sail-workflows\/.*\.md$/,
  /^\.github\//,
  /^\.githooks\//,
  /^[^/]+\.md$/,
  /^LICENSE$/,
  /^\.gitignore$/,
  /^biome\.json$/,
];

/** Where the files that import or name other files live. test/fixtures is data, reached through the paths it's at. */
const CODE = ['src', 'scripts', 'test', 'bin'];
const TESTED = [...CODE, 'schemas', 'types'];

/** The helper that copies the checkout's own `.sail/`: a test whose helpers reach it runs sail's own workflows. */
const OWN_COPY = 'test/helpers/own-sail.ts';

/** The tsconfig paths a repository's `.sail/` code and the type tests import sail through. */
const ALIASES: Record<string, string> = { sail: 'src/sdk/index.ts', 'sail/intakes': 'src/sdk/intakes.ts' };

/** sail's workflow package, which `.sail/` imports as `sail-workflows/<path>`. */
const PACKAGE = 'packages/sail-workflows';

/** The folders laid out like a `.sail/`: sail's own and its workflow package. */
const SAIL_ROOTS = ['.sail', PACKAGE];

/** The folder of SAIL_ROOTS `path` is under and its segments after it, or undefined when it is under neither. */
function inRoot(path: string): { root: string; rest: string[] } | undefined {
  const root = SAIL_ROOTS.find((each) => path.startsWith(`${each}/`));
  return root === undefined ? undefined : { root, rest: path.slice(root.length + 1).split('/') };
}

export type Selection =
  | { readonly kind: 'all'; readonly reason: string }
  | {
      readonly kind: 'some';
      readonly tests: readonly string[];
      /** The tests that copy `.sail/` and were left to CI's verify, and the first changed path that left them. */
      readonly ci?: { readonly tests: number; readonly because: string };
    };

const IMPORT = /\b(?:from|import)\s*\(?\s*(['"])([^'"\n]+)\1/g;
const LITERAL = String.raw`(?:'[^'\n]*'|"[^"\n]*"|\`[^\`\n]*\`)`;
const LITERALS = new RegExp(`${LITERAL}(?:\\s*,\\s*${LITERAL})*`, 'g');
const CLEAN = /^[\w.@-]+$/;

/** The repository files a module imports, resolved to paths from the checkout's root. Packages are left out. */
export function importsOf(path: string, text: string, exists: (path: string) => boolean): string[] {
  const found: string[] = [];
  for (const [, , specifier = ''] of text.matchAll(IMPORT)) {
    const alias = ALIASES[specifier];
    if (alias) found.push(alias);
    const packaged = specifier.startsWith('sail-workflows/');
    if (!specifier.startsWith('.') && !packaged) continue;
    const base = packaged
      ? `${PACKAGE}/${specifier.slice('sail-workflows/'.length)}`
      : normalize(join(dirname(path), specifier));
    const hit = [base, `${base}.ts`, join(base, 'index.ts')].find(exists);
    found.push(hit ?? base);
  }
  return found;
}

/**
 * The paths a module names outside its imports, as path segments: each run of adjacent string literals, as in
 * `join(dir, '..', 'fixtures', 'runs')`, read as one path. A lone literal counts only when it holds a `/` or names a
 * file, so `'test'` or `'repo'` on their own name nothing.
 */
export function pathsNamedIn(text: string): string[][] {
  const named: string[][] = [];
  for (const [run] of text.replace(IMPORT, '').matchAll(LITERALS)) {
    const literals = run.split(/\s*,\s*/).map((literal) => literal.slice(1, -1));
    const parts = literals.flatMap((literal) => literal.split('/'));
    const tail = parts.slice(parts.findLastIndex((part) => !CLEAN.test(part)) + 1);
    const segments = tail.filter((part) => part !== '.' && part !== '..');
    if (segments.length === 0) continue;
    const isFile = segments.length === 1 && /^[^.].*\.[a-z0-9]+$/i.test(segments[0] ?? '');
    if (literals.length > 1 || run.includes('/') || isFile) named.push(segments);
  }
  return named;
}

/**
 * Whether the file at `from` naming `segments` depends on `path`: the segments appear, in order and adjacent, among the
 * segments of `path`. Data is reached by any name. Code is reached only from outside src, which names code it runs,
 * such as bin/sail for script steps, without its tests running it, and only by a name of two or more segments, so a
 * test writing a temp `main.ts` doesn't depend on src/cli/main.ts.
 */
function names(from: string, segments: readonly string[], path: string): boolean {
  if (isCode(path) && (from.startsWith('src/') || segments.length < 2)) return false;
  const parts = path.split('/');
  for (let at = 0; at + segments.length <= parts.length; at++) {
    if (segments.every((segment, offset) => parts[at + offset] === segment)) return true;
  }
  return false;
}

const isTest = (path: string) => path.startsWith('test/') && path.endsWith('.test.ts');
const isCode = (path: string) => path.endsWith('.ts') || path.startsWith('bin/');

/** The files of the checkout at `root` that import or name others, with the edges read from each. */
function readGraph(root: string): Map<string, { imports: string[]; named: string[][] }> {
  const exists = (path: string) => existsSync(join(root, path)) && statSync(join(root, path)).isFile();
  const graph = new Map<string, { imports: string[]; named: string[][] }>();
  for (const dir of CODE) {
    if (!existsSync(join(root, dir))) continue;
    for (const name of new Bun.Glob('**/*').scanSync({ cwd: join(root, dir) })) {
      const path = `${dir}/${name}`;
      if (path.startsWith('test/fixtures/') || !(path.endsWith('.ts') || dir === 'bin')) continue;
      const text = readFileSync(join(root, path), 'utf8');
      graph.set(path, { imports: importsOf(path, text, exists), named: pathsNamedIn(text) });
    }
  }
  return graph;
}

type Edges = { imports: string[]; named: string[][] };

/**
 * The files of sail's own `.sail/` and workflow package at `root` but their prose and declarations, with the edges read
 * from their code.
 */
function readSail(root: string): Map<string, Edges> {
  const files = new Map<string, Edges>();
  if (!existsSync(join(root, '.sail'))) return files;
  const exists = (path: string) => existsSync(join(root, path)) && statSync(join(root, path)).isFile();
  const all = SAIL_ROOTS.filter((dir) => existsSync(join(root, dir))).flatMap((dir) =>
    [...new Bun.Glob('**/*').scanSync({ cwd: join(root, dir) })].map((name) => ({ name, path: `${dir}/${name}` })),
  );
  for (const { name, path } of all) {
    if (path.endsWith('.md') || path.endsWith('.d.ts') || name.split('/').includes('node_modules')) continue;
    if (!/\.(?:ts|mjs|sh)$/.test(path)) {
      files.set(path, { imports: [], named: [] });
      continue;
    }
    const text = readFileSync(join(root, path), 'utf8');
    const imports = path.endsWith('.sh') ? [] : importsOf(path, text, exists);
    files.set(path, { imports, named: pathsNamedIn(text) });
  }
  return files;
}

/** The `stages/<stage>/` folder of a path in `.sail/` or the package, or undefined outside a shared stage. */
function stageFolder(path: string): string | undefined {
  const at = inRoot(path);
  const [stages, stage, ...rest] = at?.rest ?? [];
  return at && stages === 'stages' && stage && rest.length > 0 ? `${at.root}/stages/${stage}/` : undefined;
}

/** A path cut to its stage folder when it is inside one, as segments, so a stage's files share one name. */
function cutToStage(parts: readonly string[]): string[] {
  const at = parts.indexOf('stages');
  return at !== -1 && parts.length > at + 2 ? parts.slice(0, at + 2) : [...parts];
}

/** The tests that select for changes under sail's own `.sail/` and workflow package, read from the graph of `root`. */
function sailSelector(root: string, graph: Map<string, Edges>) {
  const sail = readSail(root);
  /** The workflow `path` belongs to in either folder, or undefined. */
  const workflowOf = (path: string): string | undefined => {
    const [dir, name] = inRoot(path)?.rest ?? [];
    return dir === 'workflows' && name ? name : undefined;
  };
  const workflows = new Set<string>();
  for (const path of sail.keys()) {
    const name = workflowOf(path);
    if (name) workflows.add(name);
  }
  /**
   * Whether `segments` name the lib at `lib`, as the tail of its path from its folder, as in `lib/play.sh` or
   * `rulings.mjs`.
   */
  const namesLib = (segments: readonly string[], lib: string): boolean => {
    const at = inRoot(lib);
    if (at?.rest[0] !== 'lib') return false;
    const parts = at.rest;
    return segments.length <= parts.length && segments.every((s, i) => parts[parts.length - segments.length + i] === s);
  };
  type Reach = { files: Set<string>; named: string[][] };
  const reached = new Map<string, Reach>();
  /**
   * Every `.sail/` file workflow `name` reaches: its own, what they import, lib files they name, and whole shared stages,
   * with the names its files give. An import of a file that is gone is kept by its path, so a deleted file a workflow
   * still reaches is placed with it.
   */
  const reach = (name: string): Reach => {
    const cached = reached.get(name);
    if (cached) return cached;
    const seen = new Set<string>();
    const named: string[][] = [];
    const queue: string[] = [];
    const add = (path: string) => {
      const folder = stageFolder(path);
      const files = folder ? [...sail.keys()].filter((next) => next.startsWith(folder)) : [path];
      if (!files.some((file) => sail.has(file))) seen.add(path);
      for (const file of files) {
        if (sail.has(file) && !seen.has(file)) {
          seen.add(file);
          queue.push(file);
        }
      }
    };
    for (const path of sail.keys()) if (workflowOf(path) === name) add(path);
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      const edges = sail.get(file);
      for (const next of edges?.imports ?? []) add(next);
      for (const segments of edges?.named ?? []) {
        named.push(segments);
        for (const lib of sail.keys()) if (namesLib(segments, lib)) add(lib);
      }
    }
    const found = { files: seen, named };
    reached.set(name, found);
    return found;
  };
  /** Whether workflow `name` reaches `target`, a file that may be gone: by its path, its import, its stage or its lib name. */
  const reaches = (name: string, target: string): boolean => {
    const { files, named } = reach(name);
    const imported = [target, target.replace(/\.ts$/, ''), target.replace(/\/index\.ts$/, '')];
    if (imported.some((path) => files.has(path))) return true;
    const folder = stageFolder(target);
    if (folder && [...files].some((file) => file.startsWith(folder))) return true;
    return named.some((segments) => namesLib(segments, target));
  };

  const tests = [...graph.keys()].filter(isTest);
  const closure = (test: string): Set<string> => {
    const seen = new Set([test]);
    for (const file of seen) {
      for (const next of graph.get(file)?.imports ?? []) {
        if (next.startsWith('test/') && !isTest(next) && graph.has(next)) seen.add(next);
      }
    }
    return seen;
  };
  const closures = new Map(tests.map((test) => [test, closure(test)]));
  const copiers = tests.filter((test) => closures.get(test)?.has(OWN_COPY));
  const runs = (test: string, workflow: string): boolean =>
    [...(closures.get(test) ?? [])].some((file) =>
      (graph.get(file)?.named ?? []).some((segments) =>
        segments.some((segment, at) => segment === '--workflow' && segments[at + 1] === workflow),
      ),
    );

  /** The copiers that run `sail check` on their copy, named `'check', '--list'`: it reads all of `.sail/`'s code (ADW-648). */
  const checkers = copiers.filter((test) =>
    (graph.get(test)?.named ?? []).some((segments) =>
      segments.some((segment, at) => segment === 'check' && segments[at + 1] === '--list'),
    ),
  );

  /**
   * The tests that import `path` or name it by a path from its folder, a stage by its folder: a name of three or more
   * segments from any test, and from a unit test under test/sail/, which reads sail's own `.sail/` and package, two or
   * more, the folder left out when it names it through a constant, as in `join(SAIL, 'lib', 'x.mjs')`.
   */
  const direct = (path: string): string[] => {
    const parts = cutToStage(path.split('/'));
    const root = inRoot(path)?.root.split('/') ?? [];
    const rooted = (segments: readonly string[]) => root.every((segment, at) => segments[at] === segment);
    return tests.filter((test) => {
      const edges = graph.get(test);
      if (edges?.imports.includes(path)) return true;
      const unit = test.startsWith('test/sail/');
      return (edges?.named ?? []).some((segments) => {
        const fromRoot = rooted(segments) ? [...segments] : unit ? [...root, ...segments] : undefined;
        if (!fromRoot || segments.length < (unit ? 2 : 3)) return false;
        const cut = cutToStage(fromRoot);
        return cut.length <= parts.length && cut.every((segment, at) => parts[at] === segment);
      });
    });
  };

  /** `wide` marks a path that would select every copier, which is left to CI's verify (ADW-689). */
  const select = (path: string): { tests: string[]; wide: boolean } => {
    if (sail.size === 0) return { tests: [], wide: false };
    const found = new Set([...direct(path), ...checkers]);
    const rest = inRoot(path)?.rest ?? [];
    const [dir, name] = rest;
    if (dir !== 'workflows' && dir !== 'stages' && dir !== 'lib') return { tests: [...found], wide: true };
    const owners = new Set<string>(dir === 'workflows' && name && rest.length > 2 ? [name] : []);
    for (const workflow of workflows) if (reaches(workflow, path)) owners.add(workflow);
    for (const workflow of owners) for (const test of copiers) if (runs(test, workflow)) found.add(test);
    return { tests: [...found], wide: false };
  };
  return { select, copiers };
}

/** The test files of the checkout at `root` that `changed` affects, or every test when a change reaches them all. */
export function selectTests(root: string, changed: readonly string[]): Selection {
  const everything = changed.find((path) => EVERYTHING.includes(path));
  if (everything) return { kind: 'all', reason: `${everything} changed` };
  const placed = changed.filter((path) => !UNTESTED.some((pattern) => pattern.test(path)));
  const ownSail = placed.filter((path) => inRoot(path) !== undefined);
  const relevant = placed.filter((path) => inRoot(path) === undefined);
  const unplaced = relevant.find((path) => !TESTED.includes(path.split('/')[0] ?? ''));
  if (unplaced) return { kind: 'all', reason: `${unplaced} changed, and no rule says which tests it reaches` };

  const graph = readGraph(root);
  const dependents = new Map<string, string[]>();
  /** The files that import or name `target`. */
  const reaching = (target: string): string[] => {
    let found = dependents.get(target);
    if (!found) {
      found = [...graph]
        .filter(([path, { imports, named }]) => {
          if (path === target) return false;
          return imports.includes(target) || named.some((segments) => names(path, segments, target));
        })
        .map(([path]) => path);
      dependents.set(target, found);
    }
    return found;
  };
  const tests = new Set<string>();
  let because: string | undefined;
  let wide: readonly string[] = [];
  if (ownSail.length > 0) {
    const { select, copiers } = sailSelector(root, graph);
    for (const path of ownSail) {
      const picked = select(path);
      if (picked.wide) because ??= path;
      for (const test of picked.tests) tests.add(test);
    }
    wide = copiers;
  }
  for (const path of relevant) {
    // Walk out from the change a step at a time, and stop at the first step that holds a test. A helper or a type-test
    // case also selects the tests beside it, which may read it without importing it, and the walk goes on past them.
    const seen = new Set([path]);
    for (let step = [path]; step.length > 0; ) {
      const reached = step.filter((file) => isTest(file) && graph.has(file));
      const helpers = new Set(step.filter((file) => file.startsWith('test/') && !isTest(file)).map(dirname));
      for (const file of graph.keys()) if (isTest(file) && helpers.has(dirname(file))) tests.add(file);
      if (reached.length > 0) {
        for (const file of reached) tests.add(file);
        break;
      }
      step = step.flatMap(reaching).filter((next) => !seen.has(next) && Boolean(seen.add(next)));
    }
  }
  const left = wide.filter((test) => !tests.has(test)).length;
  return { kind: 'some', tests: [...tests].sort(), ...(because && left > 0 ? { ci: { tests: left, because } } : {}) };
}

/** Runs git in `root`: its stdout, or undefined when it fails. */
function git(root: string, env: Record<string, string | undefined>, ...args: string[]): string | undefined {
  const result = Bun.spawnSync(['git', ...args], { cwd: root, env });
  return result.exitCode === 0 ? result.stdout.toString() : undefined;
}

/** The files that differ from the merge-base with `base`, committed, staged, unstaged or untracked: undefined when there's no merge-base. */
export function changedFiles(
  root: string,
  base: string,
  env: Record<string, string | undefined> = process.env,
): string[] | undefined {
  const mergeBase = git(root, env, 'merge-base', 'HEAD', base)?.trim();
  if (!mergeBase) return undefined;
  const diffed = git(root, env, 'diff', '--name-only', '--no-renames', mergeBase) ?? '';
  const untracked = git(root, env, 'ls-files', '--others', '--exclude-standard') ?? '';
  const lines = `${diffed}\n${untracked}`.split('\n').filter(Boolean);
  return [...new Set(lines)].sort();
}

/** The selection for the checkout at `root` against `base`: every test when there's no merge-base, as in a shallow clone. */
export function affectedTests(
  root: string,
  base: string,
  env: Record<string, string | undefined> = process.env,
): Selection {
  const changed = changedFiles(root, base, env);
  if (!changed) return { kind: 'all', reason: `no merge-base with ${base}` };
  return selectTests(root, changed);
}

/** Every test file of the checkout at `root`, for --list when the selection is all of them. */
export function allTests(root: string): string[] {
  return [...new Bun.Glob('test/**/*.test.ts').scanSync({ cwd: root })]
    .filter((path) => !path.startsWith('test/fixtures/'))
    .sort();
}

/**
 * The arguments for scripts/test.ts that run `selection` with a generous timeout: undefined when it's empty, or when
 * it's every test and `env` isn't CI's, since CI's verify runs them all. Every test means every test under test/: left
 * without a path, Bun runs any `*.test.ts` in the checkout, the ignored plan drafts under docs/ included.
 */
export function testArgs(
  selection: Selection,
  env: Record<string, string | undefined> = process.env,
): string[] | undefined {
  const timeout = ['--timeout', '60000'];
  if (selection.kind === 'all') return fullSuiteAllowed(env) ? [...timeout, './test'] : undefined;
  if (selection.tests.length === 0) return undefined;
  return [...timeout, ...selection.tests.map((path) => `./${path}`)];
}

/**
 * What the gate says before it runs: why it runs every test or leaves them to CI, how many it selected, or that it skips
 * them.
 */
export function describe(selection: Selection, env: Record<string, string | undefined> = process.env): string {
  if (selection.kind === 'all') {
    const why = `affected tests: every test, because ${selection.reason}`;
    if (fullSuiteAllowed(env)) return why;
    return `${why}. CI's verify runs them, so the test step is skipped here (SAIL_FULL_SUITE=1 runs them)`;
  }
  const count = selection.tests.length;
  const own =
    count === 0
      ? 'affected tests: none, so the test step is skipped'
      : `affected tests: ${count} file${count === 1 ? '' : 's'}`;
  if (!selection.ci) return own;
  const { tests, because } = selection.ci;
  return `${own}. The ${tests} test${tests === 1 ? ' that copies' : 's that copy'} .sail/ ${tests === 1 ? 'is' : 'are'} left to CI's verify, because ${because} changed`;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--base');
  const selection = affectedTests(checkout, at === -1 ? 'origin/staging' : (args[at + 1] ?? ''));
  console.error(describe(selection));
  if (args.includes('--list')) {
    const tests = selection.kind === 'all' ? allTests(checkout) : selection.tests;
    for (const path of tests) console.log(path);
  } else {
    const testing = testArgs(selection);
    if (testing) {
      const child = Bun.spawn([process.execPath, join(checkout, 'scripts/test.ts'), ...testing], {
        cwd: checkout,
        stdio: ['inherit', 'inherit', 'inherit'],
      });
      process.exit(await child.exited);
    }
  }
}
