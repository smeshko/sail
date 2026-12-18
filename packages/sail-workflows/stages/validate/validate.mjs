// Validates the branch in the workspace and prints the Validation: what is uncommitted, and how `bun run gate` ended:
// typecheck, lint and the affected tests. The full suite with its coverage gate is CI's `verify` check on the pull
// request, which the run doesn't wait for. The gate's output goes to stderr as it comes, so the call's log fills while the
// gate runs. A validation tests what changed since the branch's last validated commit, when it has one, so the
// validation after a fix tests only what the fix changed: typecheck and lint still check everything. One broad gate runs
// at a time on the machine: its test files already take a worker per core, and two broad gates side by side slow each
// other.
// Only a broad selection takes the lock: one of BROAD_FILES test files or fewer, none long by its recorded timing, runs
// without it, as scripts/test.ts lets any such run, and so do its reruns. A selection that can't be read takes the lock.
// The lock is lib/gate-lock.mjs's, and a broad validate's gate and reruns carry its pid in SAIL_GATE_LOCK_HOLDER, so the
// test launcher knows the lock it finds is validate's own.
// A gate that outlasts GATE_SECONDS is stopped and fails the validation, marked timed out, so a hung gate never holds the
// lock for good. The tests it failed before the stop are judged like an exit-1 gate's, and the validation never passes.
// A failing test is judged before it goes back to the implementer: one that passes when it runs again, by name, is
// flaky, and one that also fails on the branch's merge-base is the base's. Failures that are all flaky pass; failures that are
// all the base's, or flaky, set baseRed, which ends the run instead of another pass: no change of the branch fixes it.
// A gate that left the wide selection to CI's verify says so in its `affected tests:` line, which the verdicts lift, so
// the tail's cut doesn't drop it.
// Bun's output is read by lib/test-failures.mjs, which review's merge stage reads a CI log with too.
// A gate command bound as $INPUT_GATE runs by `sh -c` in place of `bun run gate`, alone: on the whole branch, with no
// selection, no lock and no rerun, which all need sail's own tooling (scripts/affected-tests.ts, scripts/test.ts). Its
// exit code decides, and its output's tail is shown. The base the branch is compared with is origin/staging, or origin/
// and the builder's `base`, bound as $INPUT_BASEBRANCH.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = process.cwd();
/** The repository's own gate command, or undefined for `bun run gate`. */
const custom = process.env.INPUT_GATE ? readFileSync(process.env.INPUT_GATE, 'utf8').trim() : undefined;
const bun = process.env.SAIL_BUN ?? 'bun';
const tail = (text, lines = 80) => text.split('\n').slice(-lines).join('\n').slice(-8000);
const GATE_SECONDS = Number(process.env.SAIL_GATE_SECONDS ?? 1500);
const RERUN_SECONDS = Number(process.env.SAIL_RERUN_SECONDS ?? 600);
// More failing tests than this are a broken change, not a flake: their files run again whole, with no name filter.
const MAX_NAMED = 40;

const status = spawnSync('git', ['-c', 'core.quotePath=false', 'status', '--porcelain=v1', '--untracked-files=all'], {
  cwd: root,
  encoding: 'utf8',
});
if (status.status !== 0) throw new Error(`git status: ${status.stderr.trim()}`);
const uncommitted = status.stdout
  .split('\n')
  .filter(Boolean)
  .map((line) => line.slice(3));

/** Runs git in the workspace: its trimmed stdout, or undefined when it fails. */
function git(...args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

const isAncestor = (commit, of) =>
  spawnSync('git', ['merge-base', '--is-ancestor', commit, of], { cwd: root }).status === 0;

// The commits that passed validation, oldest first, in the repository's common git directory: every run's workspace
// is a worktree of the same repository, so review sees the commits the factory validated.
const { baseBranch } = await import(join(process.env.SAIL_PACKAGE, 'lib', 'repository.mjs'));
const BASE = `origin/${baseBranch()}`;
const validated = join(resolve(root, git('rev-parse', '--git-common-dir') ?? '.git'), 'sail-validated');
const head = git('rev-parse', 'HEAD');

/** The branch's last validated commit. One already on the base doesn't count: its diff would hold the base's changes. */
function lastValidated() {
  let commits;
  try {
    commits = readFileSync(validated, 'utf8').split('\n').filter(Boolean);
  } catch {
    return undefined;
  }
  if (commits.length > 1000) writeFileSync(validated, `${commits.slice(-500).join('\n')}\n`);
  return commits.reverse().find((commit) => isAncestor(commit, 'HEAD') && !isAncestor(commit, BASE));
}

const since = custom === undefined ? lastValidated() : undefined;
if (since) process.stderr.write(`validate: testing what changed since ${since.slice(0, 12)}, validated last\n`);

/**
 * Runs the gate, passing its stdout and stderr through to stderr as they come, and collecting both in order. The gate
 * leads a process group of its own, so one past GATE_SECONDS is stopped with its test workers.
 */
function gate() {
  return new Promise((resolve) => {
    const argv =
      custom === undefined ? [bun, 'run', 'gate', ...(since ? ['--base', since] : [])] : ['sh', '-c', custom];
    const child = spawn(argv[0], argv.slice(1), {
      cwd: root,
      env: holderEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    const chunks = [];
    const pass = (chunk) => {
      chunks.push(chunk);
      process.stderr.write(chunk);
    };
    const stop = () => {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {}
    };
    // Its own group is out of reach of the stage's: a stopped validation stops the gate itself.
    for (const [signal, code] of [
      ['SIGTERM', 143],
      ['SIGINT', 130],
      ['SIGHUP', 129],
    ]) {
      process.once(signal, () => {
        stop();
        process.exit(code);
      });
    }
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      stop();
    }, GATE_SECONDS * 1000);
    child.stdout.on('data', pass);
    child.stderr.on('data', pass);
    child.on('error', (error) => resolve({ code: null, log: `${error.message}\n`, timedOut: false }));
    child.on('close', (code) => {
      clearTimeout(timer);
      const log = Buffer.concat(chunks).toString('utf8');
      resolve(late ? { code: null, log, timedOut: true } : { code, log, timedOut: false });
    });
  });
}

const { HOLDER_ENV, lock } = await import(join(process.env.SAIL_PACKAGE, 'lib/gate-lock.mjs'));
const { failingTests, failures, namePattern, ranCount } = await import(
  join(process.env.SAIL_PACKAGE, 'lib/test-failures.mjs')
);

/** The test files `bun run gate` would run, or undefined when the list can't be read. */
function selection() {
  const result = spawnSync(bun, ['scripts/affected-tests.ts', '--list', ...(since ? ['--base', since] : [])], {
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000,
    killSignal: 'SIGKILL',
  });
  if (result.status !== 0) return undefined;
  return result.stdout.split('\n').filter(Boolean);
}

/** The selection's files when they may run without the lock, else undefined. */
async function narrow() {
  try {
    const { LONG_FILE_MS, TIMINGS_FILE, narrowSelection, readTimings } = await import(
      join(root, 'scripts', 'full-suite.ts')
    );
    const files = selection();
    if (files === undefined) return undefined;
    const timings = readTimings(join(resolve(root, git('rev-parse', '--git-common-dir') ?? '.git'), TIMINGS_FILE));
    return narrowSelection(files, timings) ? { files, seconds: LONG_FILE_MS / 1000 } : undefined;
  } catch {
    return undefined;
  }
}

const light = custom === undefined ? await narrow() : undefined;
let holderEnv;
if (custom !== undefined) {
  holderEnv = { ...process.env };
  delete holderEnv[HOLDER_ENV];
} else if (light) {
  holderEnv = { ...process.env };
  delete holderEnv[HOLDER_ENV];
  process.stderr.write(
    `validate: ${light.files.length} affected test file(s), none over ${light.seconds} s when last run, so the gate runs without the machine's test lock\n`,
  );
} else {
  holderEnv = { ...process.env, [HOLDER_ENV]: String(process.pid) };
  await lock({ label: 'validate', waiting: (dir) => `waiting for the validation in ${dir}` });
}
const { code, log, timedOut } = await gate();
const timeoutLine = `validate: the gate outlasted ${GATE_SECONDS} s and was stopped`;
if (timedOut) process.stderr.write(`\n${timeoutLine}\n`);
const failing = custom === undefined && (code === 1 || timedOut) ? failingTests(log) : [];
const judged = failing.length > 0 ? await classify(failing) : [];
const flaky = judged.filter((each) => each.verdict === 'flaky');
const red = judged.filter((each) => each.verdict === 'base');
const ciLine = log.split('\n').find((line) => line.startsWith('affected tests:') && line.includes("CI's verify"));
const verdicts = [
  ciLine ? `validate: ${ciLine}` : '',
  // Review validates the head the factory just validated: without this line the judge reads "no tests ran" as a gap.
  code === 0 && since !== undefined && since === head
    ? `validate: ${head.slice(0, 12)} already passed the affected tests when it was validated before, and nothing changed since, so none ran again. CI's verify runs the full suite before a merge.`
    : '',
  flaky.length > 0
    ? `validate: ${flaky.length} flaky, passing on a rerun: ${flaky.map((each) => each.test).join('; ')}`
    : '',
  red.length > 0 ? `validate: ${red.length} failing on the base too: ${red.map((each) => each.test).join('; ')}` : '',
]
  .filter(Boolean)
  .join('\n');
const verify = {
  ok: code === 0,
  exitCode: code ?? -1,
  timedOut,
  tail: [timedOut ? timeoutLine : '', verdicts, (custom === undefined ? failures(log) : undefined) ?? tail(log)]
    .filter(Boolean)
    .join('\n\n'),
  failures: judged,
};
// Failures that are all flaky pass the validation; failures that are all the base's, or flaky, are the base branch's to
// fix.
const onlyFlaky = judged.length > 0 && flaky.length === judged.length;
const baseRed = red.length > 0 && red.length + flaky.length === judged.length;

/**
 * Runs `files` in `cwd` through the test launcher, only the tests `names` when given, by name. Undefined when the limit
 * stopped it; else the tests that failed, by name (Bun prints a failing test's name, but not always a passing one's),
 * `ran`, the tests Bun reports it ran, and `verdict`, false when it failed naming no test.
 */
function rerun(files, cwd, names) {
  const result = spawnSync(bun, ['scripts/test.ts', ...files, ...(names ? ['-t', namePattern(names)] : [])], {
    cwd,
    env: holderEnv,
    encoding: 'utf8',
    timeout: RERUN_SECONDS * 1000,
    killSignal: 'SIGKILL',
  });
  if (result.signal !== null || result.status === null) return undefined;
  const output = `${result.stdout}\n${result.stderr}`;
  const failed = new Set(
    output
      .split('\n')
      .filter((line) => line.startsWith('(fail) '))
      .map((line) => line.slice('(fail) '.length).replace(/ \[[\d.]+m?s\]$/, '')),
  );
  return { failed, ran: ranCount(output), verdict: !(result.status !== 0 && failed.size === 0) };
}

/**
 * Each failing test's verdict: `flaky` when a rerun of it by name in the workspace doesn't fail it, `base` when it fails
 * on the branch's merge-base with the base too, and `change` otherwise. A rerun by name that gives no verdict, short of
 * the limit, runs the whole files instead. The base is checked out in a scratch worktree with its own dependencies, and
 * removed after.
 */
async function classify(failing) {
  const files = [...new Set(failing.map((each) => each.file))];
  const named = failing.length <= MAX_NAMED;
  process.stderr.write(`validate: running ${failing.length} failing test(s) in ${files.length} file(s) again\n`);
  let again = rerun(files, root, named ? failing.map((each) => each.test) : undefined);
  if (named && again !== undefined && (!again.verdict || again.ran === undefined || again.ran < failing.length)) {
    process.stderr.write('validate: the rerun by name gave no verdict, so the whole files run again\n');
    again = rerun(files, root);
  }
  const failedAgain = again?.verdict ? again.failed : undefined;
  const still = failing.filter((each) => failedAgain === undefined || failedAgain.has(each.test));
  const verdict = (each, base) => ({
    ...each,
    verdict: !still.includes(each) ? 'flaky' : base?.has(each.test) ? 'base' : 'change',
  });
  const mergeBase = git('merge-base', 'HEAD', BASE);
  const onBase = [...new Set(still.map((each) => each.file))].filter(
    (file) =>
      mergeBase !== undefined &&
      spawnSync('git', ['cat-file', '-e', `${mergeBase}:${file}`], { cwd: root }).status === 0,
  );
  if (onBase.length === 0) return failing.map((each) => verdict(each, undefined));
  const dir = mkdtempSync(join(tmpdir(), 'sail-validate-base-'));
  try {
    process.stderr.write(`validate: running ${onBase.length} test file(s) on the base, ${mergeBase.slice(0, 12)}\n`);
    if (spawnSync('git', ['worktree', 'add', '--detach', dir, mergeBase], { cwd: root }).status !== 0) {
      return failing.map((each) => verdict(each, undefined));
    }
    const installed = spawnSync(bun, ['install', '--frozen-lockfile'], { cwd: dir, encoding: 'utf8' });
    let base;
    if (installed.status === 0) {
      let onBaseAgain = rerun(onBase, dir, named ? still.map((each) => each.test) : undefined);
      if (named && onBaseAgain !== undefined && !onBaseAgain.verdict) onBaseAgain = rerun(onBase, dir);
      base = onBaseAgain?.verdict ? onBaseAgain.failed : undefined;
    }
    return failing.map((each) => verdict(each, base));
  } finally {
    spawnSync('git', ['worktree', 'remove', '--force', dir], { cwd: root });
    rmSync(dir, { recursive: true, force: true });
  }
}

const ok = uncommitted.length === 0 && !timedOut && (verify.ok || onlyFlaky);
if (ok && head) appendFileSync(validated, `${head}\n`);
console.log(JSON.stringify({ ok, uncommitted, verify, baseRed }));
process.exit(ok ? 0 : 1);
