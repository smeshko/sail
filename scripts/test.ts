// Runs `bun test` in a child process that starts with a throwaway HOME and git identity.
// Bun reads HOME only at startup, and its spawns inherit that startup environment rather than a mutated
// process.env, so a test can't isolate itself: the environment has to be in place before Bun starts.
// test/setup.ts refuses to run tests that didn't come through here.
//
// The whole suite runs only on CI, where it is the verify check of every pull request: it takes about ten minutes
// there, and longer on a laptop. Locally a run names its files or folders, and SAIL_FULL_SUITE=1 overrides.
//
// On CI, or with SAIL_TEST_SILENCE_SECONDS, the child's output goes through this process, and a run that prints nothing
// for 600 s (that variable's value; 0 is off) is stopped: a worker blocked in a synchronous call never reaches its own
// timeout. The child's process tree goes to stderr, then the test file each process of it was in (scripts/test-running.ts,
// a preload the launcher passes only while the watchdog is on, writes a marker per worker under the throwaway HOME),
// then it is killed. If no test had failed before the silence (no `(fail) ` line was printed), the whole selection then
// runs once more with the same options, in a fresh throwaway HOME, and its result is the launcher's. A test that had
// failed, or a second silence, ends the run with exit 1. Locally the child inherits stdio.
//
// Inside a sail run (RUN_ID set), a broad run (see broadRun) takes the machine's gate lock first, the one validate holds
// while the gate of a broad selection runs: one broad run goes at a time, so several runs' test files don't overload the machine. It waits up
// to SAIL_TEST_LOCK_SECONDS (180, also when that is no number of seconds) and then stops with exit 2. Validate's own
// gate is let through: it names its pid in SAIL_GATE_LOCK_HOLDER, or is an ancestor of this process.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { broadRun, fullSuiteAllowed, timingOptions, wholeSuite } from './full-suite';
import { descendants, failureScanner, RUNNING_ENV, runningFiles, silenceSeconds, workerFiles } from './test-watchdog';

const args = process.argv.slice(2);
if (wholeSuite(args) && !fullSuiteAllowed(process.env)) {
  console.error(
    'scripts/test.ts: the whole suite runs on CI, as the verify check of every pull request. ' +
      'Locally, run test files or folders by name (bun run test ./test/cli/port.test.ts), ' +
      'or bun run gate for the ones your branch affects. SAIL_FULL_SUITE=1 runs it here anyway.',
  );
  process.exit(2);
}

interface GateLock {
  HOLDER_ENV: string;
  holder(): { pid: number; dir: string } | undefined;
  heldBy(pid: number): boolean;
  lock(options: { label: string; waiting: (dir: string) => string; seconds?: number }): Promise<boolean>;
}

/** Whether `pid` is this process's ancestor, within 10 levels: `ps` names each parent, and one that fails ends the walk. */
function isAncestor(pid: number): boolean {
  let at = process.pid;
  for (let level = 0; level < 10 && at > 1; level++) {
    const ps = Bun.spawnSync(['ps', '-o', 'ppid=', '-p', String(at)]);
    if (ps.exitCode !== 0) return false;
    at = Number(ps.stdout.toString().trim());
    if (at === pid) return true;
  }
  return false;
}

if (process.env.RUN_ID && broadRun(args)) {
  const gate = (await import(
    join(import.meta.dir, '..', 'packages', 'sail-workflows', 'lib', 'gate-lock.mjs')
  )) as GateLock;
  const held = gate.holder()?.pid;
  const mine = gate.heldBy(Number(process.env[gate.HOLDER_ENV])) || (held !== undefined && isAncestor(held));
  const given = Number(process.env.SAIL_TEST_LOCK_SECONDS?.trim() || Number.NaN);
  const seconds = Number.isFinite(given) && given >= 0 ? given : 180;
  if (!mine) {
    const taken = await gate.lock({
      label: 'scripts/test.ts',
      waiting: (dir) => `waiting up to ${seconds} s for the gate in ${dir}, which holds the machine's test lock`,
      seconds,
    });
    if (!taken) {
      console.error(
        `scripts/test.ts: another run's gate holds the machine's test lock (${gate.holder()?.dir ?? 'another workspace'}), ` +
          `so this run stopped after ${seconds} s. Run the test files you changed by name, 5 or fewer at a time; ` +
          'validation runs the gate after you.',
      );
      process.exit(2);
    }
  }
}

// A sail step points TMPDIR, TMP and TEMP at its try's scratch folder, inside the clone's run directory. Inherited,
// the throwaway HOME, every temp repository and a test that needs a folder outside any git repository would sit in the
// clone's git tree, so inside a run the tests get the system's temp directory instead.
if (process.env.RUN_ID) {
  for (const name of ['TMPDIR', 'TMP', 'TEMP']) delete process.env[name];
}

const makeHome = () => realpathSync(mkdtempSync(join(tmpdir(), 'sail-test-home-')));

// Git exports GIT_DIR and friends to hooks; inherited, they would point a test's git calls at the real checkout. A
// sail script step exports SAIL_CONFIG and friends; inherited, a test's sail would read the run's project.yaml
// instead of its temp repository's, a test's claim would comment with the run's RUN_ID, and a run of a test's own
// that names no workflow package would still see the outer run's SAIL_PACKAGE. The opt-in SAIL_LIVE* switches pass
// through.
const STEP_VARIABLES = new Set([
  'SAIL_CONFIG',
  'SAIL_EVENTS',
  'SAIL_BUN',
  'SAIL_PACKAGE',
  'RUN_ID',
  'SAIL_GATE_LOCK_HOLDER',
]);
function environment(home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith('GIT_') && !STEP_VARIABLES.has(key)) env[key] = value;
  }
  Object.assign(env, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'sail test',
    GIT_AUTHOR_EMAIL: 'test@sail.invalid',
    GIT_COMMITTER_NAME: 'sail test',
    GIT_COMMITTER_EMAIL: 'test@sail.invalid',
    SAIL_TEST_HOME: home,
    SAIL_KEEP_AWAKE: 'off',
    SAIL_CREDENTIAL_LOOKUP: 'off',
  });
  return env;
}

const given = (option: string) => args.some((arg) => arg === option || arg.startsWith(`${option}=`));

// Many tests spawn the sail CLI or git, and on a loaded machine they outrun Bun's 5 s default per test. A caller's
// own --timeout wins. bunfig.toml can't hold this: Bun ignores a `timeout` under [test].
const timeout = given('--timeout') ? [] : ['--timeout', '60000'];

// The files run in parallel, a worker per core, and most of a test's time is the processes it waits on. Each run
// records how long each file took in the repository's common git directory, shared by its worktrees, and the next
// starts the slowest first. A caller's own --parallel wins: --parallel=1 runs the files one at a time.
const parallel = given('--parallel') ? [] : [`--parallel=${availableParallelism()}`, ...timings()];

/** The options that read and update the per-file timings, or none outside a git checkout. */
function timings(): string[] {
  const common = Bun.spawnSync(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: import.meta.dir,
    env: { PATH: process.env.PATH ?? '' },
  });
  if (common.exitCode !== 0) return [];
  return timingOptions(args, common.stdout.toString().trim());
}

const silence = silenceSeconds(process.env);
const preload = silence === undefined ? [] : ['--preload', join(import.meta.dir, 'test-running.ts')];
const command = [process.execPath, 'test', ...timeout, ...parallel, ...preload, ...args];

if (silence === undefined) {
  const home = makeHome();
  const child = Bun.spawn(command, { env: environment(home), stdio: ['inherit', 'inherit', 'inherit'] });
  const code = await child.exited;
  rmSync(home, { recursive: true, force: true });
  process.exit(code);
}

/** One watched run of `command` in a throwaway HOME of its own: its exit code, or, when it printed nothing for `silence` s and was stopped, the test file each worker was in and whether a test had failed. */
async function watched(limit: number): Promise<{ code: number } | { files: string[]; failed: boolean }> {
  const home = makeHome();
  const runningDir = join(home, '.sail-test-running');
  const env = environment(home);
  env[RUNNING_ENV] = runningDir;
  const child = Bun.spawn(command, { env, stdio: ['inherit', 'pipe', 'pipe'] });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;
  let arm = () => {};
  const stopped = new Promise<void>((resolve) => {
    arm = () => {
      clearTimeout(timer);
      if (ended) return;
      timer = setTimeout(resolve, limit * 1000);
    };
    arm();
  });
  const out = failureScanner();
  const err = failureScanner();
  const forward = async (
    stream: ReadableStream<Uint8Array>,
    sink: NodeJS.WriteStream,
    scanner: ReturnType<typeof failureScanner>,
  ) => {
    for await (const chunk of stream) {
      sink.write(chunk);
      scanner.push(chunk);
      arm();
    }
  };
  const forwarded = Promise.all([
    forward(child.stdout, process.stdout, out),
    forward(child.stderr, process.stderr, err),
  ]);

  // A process the run left behind may hold the pipes open, so once bun test has exited its output gets 2 s to drain.
  const exited = child.exited.then(async (code) => {
    ended = true;
    clearTimeout(timer);
    await Promise.race([forwarded, Bun.sleep(2000)]);
    return { code };
  });
  const outcome = await Promise.race([exited, stopped.then(() => undefined)]);
  clearTimeout(timer);
  if (outcome) {
    rmSync(home, { recursive: true, force: true });
    return outcome;
  }

  console.error(
    `scripts/test.ts: bun test printed nothing for ${limit} s, so it is stopped. Its processes, with how long each has run:`,
  );
  const listing = Bun.spawnSync(['ps', '-A', '-o', 'pid=,ppid=,etime=,stat=,command=']);
  const tree = listing.exitCode === 0 ? descendants(listing.stdout.toString(), child.pid) : [];
  if (listing.exitCode === 0) console.error(tree.join('\n'));
  else console.error('(ps could not list the processes)');
  const inside = workerFiles(tree, runningFiles(runningDir), realpathSync(process.cwd()));
  console.error('The test file each was in:');
  console.error(inside.length > 0 ? inside.join('\n') : '(no test file was running)');
  for (const line of tree.reverse()) {
    const pid = Number(line.trim().split(/\s+/)[0]);
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  child.kill('SIGKILL');
  await child.exited;
  rmSync(home, { recursive: true, force: true });
  return { files: inside, failed: out.failed || err.failed };
}

const filesLines = (files: string[]) => (files.length > 0 ? files.join('\n') : '(no test file was running)');

const first = await watched(silence);
if ('code' in first) process.exit(first.code);
if (first.failed) {
  console.error('scripts/test.ts: a test had failed before the silence, so the tests are not run again.');
  process.exit(1);
}
console.error(
  'scripts/test.ts: no test had failed before the silence, so the whole selection runs again, once, with the same options.',
);
const second = await watched(silence);
if ('code' in second) {
  console.error(
    `scripts/test.ts: the second run exited with ${second.code}. The first was stopped after ${silence} s of silence, its workers in:`,
  );
  console.error(filesLines(first.files));
  process.exit(second.code);
}
console.error(
  `scripts/test.ts: the second run printed nothing for ${silence} s too, so the run fails. The test file each worker was in, on the second run:`,
);
console.error(filesLines(second.files));
process.exit(1);
