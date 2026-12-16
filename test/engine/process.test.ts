import { afterEach, expect, spyOn, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  descendantGroups,
  liveGroups,
  type ProcessEnd,
  type ProcessOptions,
  runProcess,
  stopGroup,
  stopLiveGroups,
  trackGroup,
  untrackGroup,
} from '../../src/engine/process';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Scratch {
  dir: string;
  options: (command: string[], more?: Partial<ProcessOptions>) => ProcessOptions;
  script: (name: string, body: string, mode?: number) => string;
  log: (name: 'stdout' | 'stderr') => string;
}

function scratch(): Scratch {
  const dir = mkdtempSync(join(tmpdir(), 'sail-process-'));
  dirs.push(dir);
  return {
    dir,
    options: (command, more = {}) => ({
      command,
      cwd: dir,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      stdout: join(dir, 'stdout.log'),
      stderr: join(dir, 'stderr.log'),
      timeoutMs: 10_000,
      graceMs: 500,
      ...more,
    }),
    script: (name, body, mode = 0o755) => {
      const path = join(dir, name);
      writeFileSync(path, `#!/bin/bash\n${body}\n`);
      chmodSync(path, mode);
      return path;
    },
    log: (name) => readFileSync(join(dir, `${name}.log`), 'utf8'),
  };
}

/**
 * True while `pid` names a live process. Signal 0 also reaches a zombie, a process that exited and that its parent hasn't
 * reaped, and Bun sometimes never reaps one (ADW-633), so `ps` is asked for the state of a process that answers.
 */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    const state = Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(pid)])
      .stdout.toString()
      .trim();
    return state !== '' && !state.startsWith('Z');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

test('alive is true for a running process and false for one that exited and was never reaped', async () => {
  // The shell starts a child, then becomes a sleep that never waits for it, so the child stays a zombie. The child
  // outlives the exec: one that exits first can be reaped by bash itself, as it was on Linux in CI.
  const parent = Bun.spawn(['bash', '-c', 'sleep 0.3 & echo $!; exec sleep 30'], { stdout: 'pipe' });
  try {
    const { value } = await parent.stdout.getReader().read();
    const zombie = Number(new TextDecoder().decode(value).trim());
    const state = () =>
      Bun.spawnSync(['ps', '-o', 'stat=', '-p', String(zombie)])
        .stdout.toString()
        .trim();
    const deadline = performance.now() + 10_000;
    while (!state().startsWith('Z') && performance.now() < deadline) await Bun.sleep(20);
    expect(state()).toStartWith('Z');
    expect(() => process.kill(zombie, 0)).not.toThrow();
    expect({ zombie: alive(zombie), parent: alive(parent.pid) }).toEqual({ zombie: false, parent: true });
  } finally {
    parent.kill('SIGKILL');
    await parent.exited;
  }
});

const pidIn = (path: string): number => Number(readFileSync(path, 'utf8').trim());

async function timed(options: ProcessOptions): Promise<{ end: ProcessEnd; ms: number }> {
  const started = performance.now();
  const end = await runProcess(options);
  return { end, ms: performance.now() - started };
}

test('the exit code is reported, and stdout and stderr land in their logs', async () => {
  const s = scratch();
  const end = await runProcess(s.options(['bash', '-c', 'echo out; echo err >&2; exit 3']));
  expect(end).toEqual({ started: true, code: 3, signal: null, timedOut: false, aborted: false });
  expect(s.log('stdout')).toBe('out\n');
  expect(s.log('stderr')).toBe('err\n');
});

test('the command runs from cwd with only the environment it is given', async () => {
  const s = scratch();
  const end = await runProcess(
    s.options(['bash', '-c', 'pwd -P; echo "$ONLY"; printenv HOME || echo unset'], {
      env: { PATH: process.env.PATH ?? '', ONLY: 'yes' },
    }),
  );
  expect(end).toMatchObject({ code: 0 });
  expect(s.log('stdout')).toBe(`${realpathSync(s.dir)}\nyes\nunset\n`);
});

test('a timeout stops the group with SIGTERM', async () => {
  const s = scratch();
  const { end, ms } = await timed(s.options(['sleep', '5'], { timeoutMs: 1000 }));
  console.log(`timeout: ${Math.round(ms)} ms`);
  expect(end).toEqual({ started: true, code: null, signal: 'SIGTERM', timedOut: true, aborted: false });
  expect(ms).toBeLessThan(3500);
});

/**
 * Stops `options`' command with an abort once `ready` exists, and times the stop from the abort. A timeout starts at
 * spawn, and a loaded machine can take longer than it to start bash, so a test that needs the script's first lines run
 * waits for them instead.
 */
async function stoppedWhenReady(options: ProcessOptions, ready: string): Promise<{ end: ProcessEnd; ms: number }> {
  const controller = new AbortController();
  const running = runProcess({ ...options, signal: controller.signal });
  while (!existsSync(ready)) await Bun.sleep(20);
  const aborted = performance.now();
  controller.abort();
  const end = await running;
  return { end, ms: performance.now() - aborted };
}

test('a script that ignores SIGTERM is killed after the grace period', async () => {
  const s = scratch();
  const ready = join(s.dir, 'ready');
  // exec, so the leader is the sleep, which inherits the ignored SIGTERM, rather than a bash waiting for it.
  const run = s.script('stubborn.sh', `trap '' TERM\ntouch "${ready}"\nexec sleep 5`);
  const { end, ms } = await stoppedWhenReady(s.options([run], { graceMs: 500 }), ready);
  console.log(`SIGKILL after grace: ${Math.round(ms)} ms`);
  expect(end).toMatchObject({ started: true, code: null, signal: 'SIGKILL', aborted: true });
  expect(ms).toBeGreaterThanOrEqual(500);
  expect(ms).toBeLessThan(3000);
});

test('a background grandchild dies with the group when it is stopped', async () => {
  const s = scratch();
  const pidFile = join(s.dir, 'grandchild.pid');
  // Renamed into place, so the file is there only once the pid is in it.
  const run = s.script(
    'spawner.sh',
    `sleep 30 &\necho $! > "${pidFile}.tmp"\nmv "${pidFile}.tmp" "${pidFile}"\nexec sleep 5`,
  );
  const { end } = await stoppedWhenReady(s.options([run]), pidFile);
  expect(end).toMatchObject({ aborted: true });
  expect(alive(pidIn(pidFile))).toBe(false);
});

test('whatever a script leaves running is stopped once it exits', async () => {
  const s = scratch();
  const pidFile = join(s.dir, 'leftover.pid');
  const run = s.script('leaver.sh', `sleep 30 &\necho $! > "${pidFile}"\nexit 0`);
  const { end, ms } = await timed(s.options([run]));
  console.log(`leftover stopped: ${Math.round(ms)} ms`);
  expect(end).toEqual({ started: true, code: 0, signal: null, timedOut: false, aborted: false });
  // Well short of the leftover's 30 s, with room for a loaded machine to start bash.
  expect(ms).toBeLessThan(15_000);
  expect(alive(pidIn(pidFile))).toBe(false);
});

test.each([
  ['a missing command', (s: Scratch) => join(s.dir, 'missing.sh')],
  ['a file without execute permission', (s: Scratch) => s.script('plain.sh', 'exit 0', 0o644)],
])('%s does not start, and leaves empty logs and no open descriptor', async (_, command) => {
  const s = scratch();
  const openBefore = readdirSync('/dev/fd').length;
  const end = await runProcess(s.options([command(s)]));
  expect(end.started).toBe(false);
  expect(end).toMatchObject({ message: expect.stringMatching(/\S/) });
  expect(readdirSync('/dev/fd').length).toBe(openBefore);
  expect(s.log('stdout')).toBe('');
  expect(s.log('stderr')).toBe('');
});

test('an abort stops the group well before the timeout', async () => {
  const s = scratch();
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  const { end, ms } = await timed(s.options(['sleep', '5'], { signal: controller.signal }));
  console.log(`abort: ${Math.round(ms)} ms`);
  expect(end).toEqual({ started: true, code: null, signal: 'SIGTERM', timedOut: false, aborted: true });
  expect(ms).toBeLessThan(2000);
});

test('a signal aborted before the call stops the command at once', async () => {
  const s = scratch();
  const { end, ms } = await timed(s.options(['sleep', '5'], { signal: AbortSignal.abort() }));
  expect(end).toMatchObject({ signal: 'SIGTERM', aborted: true });
  expect(ms).toBeLessThan(1000);
});

test('stopping a group that is already gone does nothing', async () => {
  const child = Bun.spawn(['true'], { detached: true });
  await child.exited;
  const started = performance.now();
  await stopGroup(child.pid, 5000);
  expect(performance.now() - started).toBeLessThan(500);
});

/** Runs `body` with every group kill answered by EPERM, as macOS does for a group whose last members are exiting. */
async function withGroupEperm(body: () => Promise<void>): Promise<void> {
  const original = process.kill.bind(process);
  const spy = spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
    if (pid < 0) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    return original(pid, signal);
  }) as typeof process.kill);
  try {
    await body();
  } finally {
    spy.mockRestore();
  }
}

test('an EPERM from the group once the leader exits leaves the real exit', async () => {
  const s = scratch();
  await withGroupEperm(async () => {
    const end = await runProcess(s.options(['bash', '-c', 'exit 3']));
    expect(end).toEqual({ started: true, code: 3, signal: null, timedOut: false, aborted: false });
  });
});

test('a group that answers EPERM until the deadline still gets SIGKILL', async () => {
  const sent: Array<string | number | undefined> = [];
  const original = process.kill.bind(process);
  const spy = spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
    if (pid < 0) {
      sent.push(signal);
      throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    }
    return original(pid, signal);
  }) as typeof process.kill);
  try {
    const started = performance.now();
    await stopGroup(424242, 300);
    expect(performance.now() - started).toBeGreaterThanOrEqual(300);
  } finally {
    spy.mockRestore();
  }
  expect(sent[0]).toBe('SIGTERM');
  expect(sent.at(-1)).toBe('SIGKILL');
});

test('stopLiveGroups ends a group whose command is still running', async () => {
  const s = scratch();
  const pidFile = join(s.dir, 'live.pid');
  const run = s.script('live.sh', `echo $$ > "${pidFile}"\nwait`.replace('wait', 'sleep 30 &\nwait'));
  const running = runProcess(s.options([run], { graceMs: 500 }));
  while (!existsSync(pidFile)) await Bun.sleep(20);
  const pid = pidIn(pidFile);
  await stopLiveGroups(500);
  expect(await running).toMatchObject({ started: true, signal: 'SIGTERM' });
  expect(alive(pid)).toBe(false);
});

test('stopLiveGroups ends a group a harness registered, though its leader ignores SIGTERM', async () => {
  const s = scratch();
  const pidFile = join(s.dir, 'pids');
  const leader = Bun.spawn(['/bin/sh', '-c', `trap "" TERM; sleep 30 & echo $$ $! > "${pidFile}"; wait`], {
    detached: true,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  });
  let pids: number[] = [];
  try {
    while (!existsSync(pidFile) || readFileSync(pidFile, 'utf8').trim().split(' ').length < 2) await Bun.sleep(20);
    pids = readFileSync(pidFile, 'utf8').trim().split(' ').map(Number);
    trackGroup(leader.pid);
    await stopLiveGroups(300);
    const deadline = performance.now() + 3_000;
    while (pids.some(alive) && performance.now() < deadline) await Bun.sleep(20);
    for (const pid of pids) expect(alive(pid)).toBe(false);
  } finally {
    untrackGroup(leader.pid);
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  }
});

test('stopLiveGroups leaves a group alone once it is untracked', async () => {
  const child = Bun.spawn(['sleep', '30'], { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  try {
    trackGroup(child.pid);
    untrackGroup(child.pid);
    await stopLiveGroups(300);
    expect(alive(child.pid)).toBe(true);
  } finally {
    child.kill('SIGKILL');
    await child.exited;
  }
});

test('stopLiveGroups also ends a group registered while it waits out another', async () => {
  const stubborn = Bun.spawn(['/bin/sh', '-c', 'trap "" TERM; while :; do sleep 0.05; done'], {
    detached: true,
    stdin: 'ignore',
    stdout: 'ignore',
    stderr: 'ignore',
  });
  const late = Bun.spawn(['sleep', '30'], { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  try {
    await Bun.sleep(100);
    trackGroup(stubborn.pid);
    const stopping = stopLiveGroups(400);
    await Bun.sleep(100);
    trackGroup(late.pid);
    await stopping;
    const deadline = performance.now() + 3_000;
    while (alive(late.pid) && performance.now() < deadline) await Bun.sleep(20);
    expect(alive(late.pid)).toBe(false);
  } finally {
    untrackGroup(stubborn.pid);
    untrackGroup(late.pid);
    stubborn.kill('SIGKILL');
    late.kill('SIGKILL');
  }
});

/** The process group `pid` is in. */
function groupOf(pid: number): number {
  return Number(
    Bun.spawnSync(['ps', '-o', 'pgid=', '-p', String(pid)])
      .stdout.toString()
      .trim(),
  );
}

/** A script that starts a `sleep` in a process group of its own, writes its pid into `pidFile`, then waits. */
function ownGroupSleeper(s: Scratch, pidFile: string, ignoreTerm = false): string {
  return s.script(
    'own-group.sh',
    `${ignoreTerm ? "trap '' TERM\n" : ''}set -m\nsleep 30 &\necho $! > "${pidFile}.tmp"\nmv "${pidFile}.tmp" "${pidFile}"\nwait`,
  );
}

/** Kills `pid` if it is still there, so a failing test leaves no sleeper. */
function reap(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch {}
}

test('an abort ends a descendant that leads a process group of its own', async () => {
  const s = scratch();
  const pidFile = join(s.dir, 'sleeper.pid');
  const { end } = await stoppedWhenReady(s.options([ownGroupSleeper(s, pidFile)]), pidFile);
  const sleeper = pidIn(pidFile);
  const stillAlive = alive(sleeper);
  reap(sleeper);
  expect(end).toMatchObject({ started: true, aborted: true });
  expect(stillAlive).toBe(false);
  expect(liveGroups()).toEqual([]);
});

test('a descendant in its own group that ignores SIGTERM is killed after the grace', async () => {
  const s = scratch();
  const pidFile = join(s.dir, 'sleeper.pid');
  const { end, ms } = await stoppedWhenReady(s.options([ownGroupSleeper(s, pidFile, true)], { graceMs: 500 }), pidFile);
  const sleeper = pidIn(pidFile);
  // SIGKILL is sent as the stop returns, and the kernel takes a moment to reap what it kills.
  const deadline = performance.now() + 2_000;
  while (alive(sleeper) && performance.now() < deadline) await Bun.sleep(20);
  const stillAlive = alive(sleeper);
  reap(sleeper);
  expect(end).toMatchObject({ started: true, aborted: true });
  expect(ms).toBeGreaterThanOrEqual(500);
  expect(ms).toBeLessThan(3000);
  expect(stillAlive).toBe(false);
});

test('a timeout ends a descendant that leads a process group of its own', async () => {
  const s = scratch();
  const pidFile = join(s.dir, 'sleeper.pid');
  // The pid file only appears once the sleeper is up, so a loaded machine can't beat the timeout to it.
  const run = s.script(
    'own-group-timeout.sh',
    `set -m\nsleep 30 &\necho $! > "${pidFile}.tmp"\nmv "${pidFile}.tmp" "${pidFile}"\nwait`,
  );
  const end = await runProcess(s.options([run], { timeoutMs: 1500 }));
  const sleeper = pidIn(pidFile);
  const stillAlive = alive(sleeper);
  reap(sleeper);
  expect(end).toMatchObject({ started: true, timedOut: true });
  expect(stillAlive).toBe(false);
  expect(liveGroups()).toEqual([]);
});

test("descendantGroups names the groups below a leader, never the leader's own or sail's", async () => {
  const s = scratch();
  const pidFile = join(s.dir, 'pids');
  const leader = Bun.spawn(
    [
      '/bin/bash',
      '-c',
      `sleep 30 &\nsame=$!\nset -m\nsleep 30 &\necho "$same $!" > "${pidFile}.tmp"\nmv "${pidFile}.tmp" "${pidFile}"\nwait`,
    ],
    { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' },
  );
  let pids: number[] = [];
  try {
    while (!existsSync(pidFile)) await Bun.sleep(20);
    pids = readFileSync(pidFile, 'utf8').trim().split(' ').map(Number);
    const [same, own] = pids as [number, number];
    expect(groupOf(same)).toBe(leader.pid);
    expect(groupOf(own)).not.toBe(leader.pid);
    expect(descendantGroups(leader.pid)).toEqual([groupOf(own)]);
  } finally {
    for (const pid of pids) reap(pid);
    reap(leader.pid);
  }
});

test('a stop ends a process group a descendant starts during the grace period', async () => {
  const s = scratch();
  const ready = join(s.dir, 'ready');
  const pidFile = join(s.dir, 'late.pid');
  // The leader traps SIGTERM, and once its first own-group child is stopped it starts another group, in the grace.
  const run = s.script(
    'late-group.sh',
    `trap : TERM\nset -m\nsleep 30 &\nfirst=$!\ntouch "${ready}"\nwait $first\nsleep 30 &\necho $! > "${pidFile}.tmp"\nmv "${pidFile}.tmp" "${pidFile}"\nwait`,
  );
  const { end } = await stoppedWhenReady(s.options([run], { graceMs: 1500 }), ready);
  expect(existsSync(pidFile)).toBe(true);
  const late = pidIn(pidFile);
  const deadline = performance.now() + 2_000;
  while (alive(late) && performance.now() < deadline) await Bun.sleep(20);
  const stillAlive = alive(late);
  reap(late);
  expect(end).toMatchObject({ started: true, signal: 'SIGKILL', aborted: true });
  expect(stillAlive).toBe(false);
  expect(liveGroups()).toEqual([]);
});
