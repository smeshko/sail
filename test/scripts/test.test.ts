// scripts/test.ts, inside a sail run, makes a broad test run wait for the machine's gate lock, which validate holds.
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '../..');
const LAUNCHER = join(ROOT, 'scripts/test.ts');
const MODULE = join(ROOT, 'packages/sail-workflows/lib/gate-lock.mjs');
const probes = (count: number) => Array.from({ length: count }, (_, at) => `./test/lock-probe-${at}.test.ts`);

function lockDir(repo: TempRepo): string {
  const dir = join(repo.home, 'tmp');
  mkdirSync(dir, { recursive: true });
  return join(dir, 'sail-validate.lock');
}

/** A process that holds the lock until `release` appears. Its holder file says its workspace is `repo.dir`. */
async function hold(repo: TempRepo, extra = '') {
  const release = join(repo.home, 'release');
  lockDir(repo);
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      `import { lock } from ${JSON.stringify(MODULE)};
await lock({ label: 'holder', waiting: () => 'x' });
console.log('held');
${extra}
while (!(await Bun.file(${JSON.stringify(release)}).exists())) await Bun.sleep(50);`,
    ],
    { cwd: repo.dir, env: { ...repo.env, SAIL_HOME: join(repo.home, 'tmp') }, stdout: 'pipe', stderr: 'pipe' },
  );
  const reader = child.stdout.getReader();
  await reader.read();
  reader.releaseLock();
  return {
    child,
    release: async () => {
      writeFileSync(release, '');
      await child.exited;
    },
  };
}

function launch(repo: TempRepo, args: string[], env: Record<string, string> = {}, cwd = repo.dir) {
  return Bun.spawn([process.execPath, LAUNCHER, ...args], {
    cwd,
    env: { ...repo.env, SAIL_HOME: join(repo.home, 'tmp'), SAIL_TEST_LOCK_SECONDS: '2', ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  });
}

async function finish(child: ReturnType<typeof launch>) {
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, code };
}

const WAIT = (repo: TempRepo) =>
  `scripts/test.ts: waiting up to 2 s for the gate in ${repo.dir}, which holds the machine's test lock\n`;

test("a broad run under RUN_ID waits for a live holder, then stops with exit 2 naming the other run's gate", async () => {
  await withTempRepo(async (repo) => {
    const held = await hold(repo);
    const run = await finish(launch(repo, probes(6), { RUN_ID: 'ADW-1-x' }));
    expect(run.stderr).toStartWith(WAIT(repo));
    expect(run.stderr).toContain("another run's gate holds the machine's test lock");
    expect(run.stderr).toContain('Run the test files you changed by name, 5 or fewer at a time');
    expect(run.code).toBe(2);
    await held.release();
  });
});

test('a broad run takes the lock when the holder exits mid-wait, runs bun test, and frees the lock afterwards', async () => {
  await withTempRepo(async (repo) => {
    const held = await hold(repo);
    const child = launch(repo, probes(6), { RUN_ID: 'ADW-1-x', SAIL_TEST_LOCK_SECONDS: '30' });
    const done = finish(child);
    await Bun.sleep(1500);
    await held.release();
    const run = await done;
    expect(run.stderr).toStartWith(WAIT(repo).replace('2 s', '30 s'));
    expect(run.stderr).not.toContain("another run's gate");
    expect(run.code).not.toBe(2);
    expect(existsSync(lockDir(repo))).toBe(false);
  });
});

test('a SAIL_TEST_LOCK_SECONDS that is no number of seconds waits the default 180 s', async () => {
  await withTempRepo(async (repo) => {
    const held = await hold(repo);
    for (const value of ['3m', '', '-5']) {
      const child = launch(repo, probes(6), { RUN_ID: 'ADW-1-x', SAIL_TEST_LOCK_SECONDS: value });
      const stderr = child.stderr.getReader();
      const { value: first } = await stderr.read();
      child.kill();
      await child.exited;
      expect(new TextDecoder().decode(first)).toBe(WAIT(repo).replace('2 s', '180 s'));
    }
    await held.release();
  });
});

test('a run whose SAIL_GATE_LOCK_HOLDER is the live holder prints no wait line', async () => {
  await withTempRepo(async (repo) => {
    const held = await hold(repo);
    const run = await finish(
      launch(repo, probes(6), { RUN_ID: 'ADW-1-x', SAIL_GATE_LOCK_HOLDER: String(held.child.pid) }),
    );
    expect(run.stderr).not.toContain('waiting up to');
    expect(run.code).not.toBe(2);
    await held.release();
  });
});

test('a SAIL_GATE_LOCK_HOLDER naming another pid does not skip the lock', async () => {
  await withTempRepo(async (repo) => {
    const held = await hold(repo);
    const run = await finish(
      launch(repo, probes(6), { RUN_ID: 'ADW-1-x', SAIL_GATE_LOCK_HOLDER: String(process.pid) }),
    );
    expect(run.stderr).toStartWith(WAIT(repo));
    expect(run.code).toBe(2);
    await held.release();
  });
});

test('a run whose holder is its own ancestor prints no wait line', async () => {
  await withTempRepo(async (repo) => {
    lockDir(repo);
    const holder = Bun.spawn(
      [
        process.execPath,
        '-e',
        `import { lock } from ${JSON.stringify(MODULE)};
await lock({ label: 'holder', waiting: () => 'x' });
const child = Bun.spawn([process.execPath, ${JSON.stringify(LAUNCHER)}, ...${JSON.stringify(probes(6))}], { stdout: 'inherit', stderr: 'inherit' });
process.exit(await child.exited === 2 ? 2 : 0);`,
      ],
      {
        cwd: repo.dir,
        env: { ...repo.env, SAIL_HOME: join(repo.home, 'tmp'), SAIL_TEST_LOCK_SECONDS: '2', RUN_ID: 'ADW-1-x' },
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    const run = await finish(holder);
    expect(run.stderr).not.toContain('waiting up to');
    expect(run.code).toBe(0);
  });
});

test('one named file under RUN_ID, and a broad run without RUN_ID, print no wait line while the lock is held', async () => {
  await withTempRepo(async (repo) => {
    const held = await hold(repo);
    const narrow = await finish(launch(repo, probes(1), { RUN_ID: 'ADW-1-x' }));
    expect(narrow.stderr).not.toContain('waiting up to');
    expect(narrow.code).not.toBe(2);
    const noRun = await finish(launch(repo, probes(6)));
    expect(noRun.stderr).not.toContain('waiting up to');
    expect(noRun.code).not.toBe(2);
    await held.release();
  });
});

const sleepers = () => Bun.spawnSync(['ps', '-A', '-o', 'command=']).stdout.toString().split('\n');

test("a sail step's own variables, SAIL_PACKAGE among them, never reach the tests", async () => {
  await withTempRepo(async (repo) => {
    lockDir(repo);
    mkdirSync(join(repo.dir, 'test'), { recursive: true });
    const names = ['SAIL_CONFIG', 'SAIL_EVENTS', 'SAIL_BUN', 'SAIL_PACKAGE', 'RUN_ID', 'SAIL_GATE_LOCK_HOLDER'];
    writeFileSync(
      join(repo.dir, 'test/env.test.ts'),
      `import { test } from 'bun:test';\ntest('env', () => { console.log('seen: ' + ${JSON.stringify(names)}.filter((name) => process.env[name] !== undefined).join(',')); });\n`,
    );
    const outer = Object.fromEntries(names.map((name) => [name, `/outer/${name}`]));
    const run = await finish(launch(repo, ['./test/env.test.ts'], outer));
    expect(run.code).toBe(0);
    expect(`${run.stdout}${run.stderr}`).toContain('seen: \n');
  });
}, 60_000);

test('a run that prints nothing for SAIL_TEST_SILENCE_SECONDS is stopped with exit 1, printing its process tree', async () => {
  await withTempRepo(async (repo) => {
    lockDir(repo);
    mkdirSync(join(repo.dir, 'test'), { recursive: true });
    const marker = `sleep ${60 + (process.pid % 1000) / 1000}`;
    writeFileSync(
      join(repo.dir, 'test/hang.test.ts'),
      `import { test } from 'bun:test';\ntest('hangs', () => { Bun.spawnSync(['sleep', '${marker.slice(6)}']); });\n`,
    );
    const started = Date.now();
    const run = await finish(launch(repo, ['./test/hang.test.ts'], { SAIL_TEST_SILENCE_SECONDS: '2' }));
    expect(run.code).toBe(1);
    expect(run.stderr).toContain('bun test printed nothing for 2 s, so it is stopped');
    expect(run.stderr.split('\n').some((line) => line.includes(marker))).toBe(true);
    expect(Date.now() - started).toBeLessThan(30_000);
    await Bun.sleep(300);
    expect(sleepers().some((line) => line.includes(marker))).toBe(false);
  });
}, 60_000);

test('a run the watchdog stops names the test file its worker was in, and not one that ended', async () => {
  await withTempRepo(async (repo) => {
    lockDir(repo);
    mkdirSync(join(repo.dir, 'test'), { recursive: true });
    writeFileSync(
      join(repo.dir, 'test/hang.test.ts'),
      `import { test } from 'bun:test';\ntest('hangs', () => { Bun.spawnSync(['sleep', '${61 + (process.pid % 1000) / 1000}']); });\n`,
    );
    writeFileSync(
      join(repo.dir, 'test/pass.test.ts'),
      "import { expect, test } from 'bun:test';\ntest('passes', () => { expect(1).toBe(1); });\n",
    );
    const run = await finish(
      launch(repo, ['./test/hang.test.ts', './test/pass.test.ts'], { SAIL_TEST_SILENCE_SECONDS: '2' }),
    );
    expect(run.code).toBe(1);
    const lines = run.stderr.split('\n');
    const at = lines.indexOf('The test file each was in:');
    expect(at).toBeGreaterThan(0);
    const next = lines.findIndex((line, index) => index > at && line.startsWith('scripts/test.ts: '));
    const after = lines.slice(at + 1, next === -1 ? undefined : next);
    const named = after.find((line) => /^\s+\d+\s+test\/hang\.test\.ts$/.test(line));
    expect(named).toBeDefined();
    const pid = named?.trim().split(/\s+/)[0];
    expect(lines.slice(0, at).some((line) => line.trim().split(/\s+/)[0] === pid)).toBe(true);
    expect(after.some((line) => line.includes('pass.test.ts'))).toBe(false);
  });
}, 60_000);

const hanging = (flag: string, seconds: number) =>
  `import { test } from 'bun:test';\nimport { existsSync, writeFileSync } from 'node:fs';\n` +
  `const flag = ${JSON.stringify(flag)};\n` +
  `test('hangs once', () => { if (!existsSync(flag)) { writeFileSync(flag, ''); Bun.spawnSync(['sleep', '${seconds}']); } });\n`;

test('a run that goes silent once and passes the second time exits 0, naming the files the first run was in', async () => {
  await withTempRepo(async (repo) => {
    lockDir(repo);
    mkdirSync(join(repo.dir, 'test'), { recursive: true });
    writeFileSync(join(repo.dir, 'test/once.test.ts'), hanging(join(repo.dir, 'once.flag'), 62.1));
    const run = await finish(launch(repo, ['./test/once.test.ts'], { SAIL_TEST_SILENCE_SECONDS: '2' }));
    expect(run.code).toBe(0);
    expect(run.stderr.split('bun test printed nothing for 2 s, so it is stopped').length - 1).toBe(1);
    expect(run.stderr).toContain('so the whole selection runs again, once, with the same options.');
    const lines = run.stderr.split('\n');
    const at = lines.findIndex((line) =>
      line.includes('the second run exited with 0. The first was stopped after 2 s of silence, its workers in:'),
    );
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toMatch(/^\s+\d+\s+test\/once\.test\.ts$/);
    expect(run.stdout + run.stderr).toContain('1 pass');
  });
}, 60_000);

test('a run that goes silent on both runs exits 1 after exactly two runs, naming the file', async () => {
  await withTempRepo(async (repo) => {
    lockDir(repo);
    mkdirSync(join(repo.dir, 'test'), { recursive: true });
    const marker = `sleep ${63 + (process.pid % 1000) / 1000}`;
    const counter = join(repo.dir, 'counter');
    writeFileSync(
      join(repo.dir, 'test/twice.test.ts'),
      `import { test } from 'bun:test';\nimport { appendFileSync } from 'node:fs';\n` +
        `test('hangs', () => { appendFileSync(${JSON.stringify(counter)}, 'run\\n'); Bun.spawnSync(['sleep', '${marker.slice(6)}']); });\n`,
    );
    const run = await finish(launch(repo, ['./test/twice.test.ts'], { SAIL_TEST_SILENCE_SECONDS: '2' }));
    expect(run.code).toBe(1);
    const lines = run.stderr.split('\n');
    const at = lines.findIndex((line) =>
      line.includes('the second run printed nothing for 2 s too, so the run fails.'),
    );
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toMatch(/^\s+\d+\s+test\/twice\.test\.ts$/);
    expect(readFileSync(counter, 'utf8').split('\n').filter(Boolean)).toHaveLength(2);
    await Bun.sleep(300);
    expect(sleepers().some((line) => line.includes(marker))).toBe(false);
  });
}, 60_000);

test('a run that goes silent after a test failed exits 1 without running again', async () => {
  await withTempRepo(async (repo) => {
    lockDir(repo);
    mkdirSync(join(repo.dir, 'test'), { recursive: true });
    writeFileSync(
      join(repo.dir, 'test/fail.test.ts'),
      "import { expect, test } from 'bun:test';\ntest('fails', () => { expect(1).toBe(2); });\n",
    );
    writeFileSync(
      join(repo.dir, 'test/hang.test.ts'),
      `import { test } from 'bun:test';\ntest('hangs', () => { Bun.spawnSync(['sleep', '${64 + (process.pid % 1000) / 1000}']); });\n`,
    );
    const run = await finish(
      launch(repo, ['./test/fail.test.ts', './test/hang.test.ts'], { SAIL_TEST_SILENCE_SECONDS: '3' }),
    );
    expect(run.code).toBe(1);
    expect(run.stderr).toContain('(fail) ');
    expect(run.stderr).toContain('a test had failed before the silence, so the tests are not run again.');
    expect(run.stderr.split('bun test printed nothing for').length - 1).toBe(1);
    expect(run.stderr).not.toContain('runs again');
  });
}, 60_000);

test("a failing test with no silence exits with bun test's code and prints no second-run line", async () => {
  await withTempRepo(async (repo) => {
    lockDir(repo);
    mkdirSync(join(repo.dir, 'test'), { recursive: true });
    writeFileSync(
      join(repo.dir, 'test/fail.test.ts'),
      "import { expect, test } from 'bun:test';\ntest('fails', () => { expect(1).toBe(2); });\n",
    );
    const run = await finish(launch(repo, ['./test/fail.test.ts'], { SAIL_TEST_SILENCE_SECONDS: '15' }));
    expect(run.code).toBe(1);
    expect(run.stderr).not.toContain('printed nothing');
    expect(run.stderr).not.toContain('runs again');
    expect(run.stderr).not.toContain('the second run');
  });
}, 60_000);

test('a run that keeps printing is not stopped by the watchdog', async () => {
  await withTempRepo(async (repo) => {
    lockDir(repo);
    mkdirSync(join(repo.dir, 'test'), { recursive: true });
    writeFileSync(
      join(repo.dir, 'test/pass.test.ts'),
      "import { expect, test } from 'bun:test';\ntest('passes', async () => {\n  for (let at = 0; at < 8; at++) {\n    console.log('still going', at);\n    await Bun.sleep(500);\n  }\n  expect(1).toBe(1);\n});\n",
    );
    const run = await finish(launch(repo, ['./test/pass.test.ts'], { SAIL_TEST_SILENCE_SECONDS: '2' }));
    expect(run.code).toBe(0);
    expect(run.stdout + run.stderr).toContain('1 pass');
    expect(run.stderr).not.toContain('printed nothing');
    expect(run.stderr).not.toContain('The test file each was in:');
  });
}, 60_000);

test('a passing run whose leftover process holds the output pipes exits with the code bun test exited with', async () => {
  await withTempRepo(async (repo) => {
    lockDir(repo);
    mkdirSync(join(repo.dir, 'test'), { recursive: true });
    const pidFile = join(repo.home, 'leftover.pid');
    writeFileSync(
      join(repo.dir, 'test/leftover.test.ts'),
      `import { expect, test } from 'bun:test';
test('leaves a process behind', () => {
  Bun.spawnSync(['sh', '-c', 'sleep 30 & echo $! > ${pidFile}'], { stdio: ['ignore', 'inherit', 'inherit'] });
  expect(1).toBe(1);
});
`,
    );
    const started = Date.now();
    try {
      const run = await finish(launch(repo, ['./test/leftover.test.ts'], { SAIL_TEST_SILENCE_SECONDS: '15' }));
      expect(run.stderr).not.toContain('printed nothing');
      expect(run.code).toBe(0);
      expect(Date.now() - started).toBeLessThan(12_000);
    } finally {
      const pid = Number(
        (
          await Bun.file(pidFile)
            .text()
            .catch(() => '')
        ).trim(),
      );
      if (pid) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          // already gone
        }
      }
    }
  });
}, 60_000);

test("under RUN_ID, tests and their HOME get a temp directory outside the step's scratch folder", async () => {
  await withTempRepo(async (repo) => {
    lockDir(repo);
    const scratch = join(repo.dir, '.sail-runs/ADW-1-x/01-validate/call-1/tmp');
    mkdirSync(scratch, { recursive: true });
    mkdirSync(join(repo.dir, 'test'), { recursive: true });
    writeFileSync(
      join(repo.dir, 'test/where.test.ts'),
      "import { test } from 'bun:test';\nimport { tmpdir } from 'node:os';\ntest('where', () => {\n  console.log('WHERE', JSON.stringify([tmpdir(), process.env.TMP ?? '', process.env.TEMP ?? '', process.env.HOME]));\n});\n",
    );
    const run = await finish(
      launch(repo, ['./test/where.test.ts'], { RUN_ID: 'ADW-1-x', TMPDIR: scratch, TMP: scratch, TEMP: scratch }),
    );
    expect(run.code).toBe(0);
    const line = `${run.stdout}\n${run.stderr}`.split('\n').find((at) => at.startsWith('WHERE '));
    const paths = JSON.parse(line?.slice('WHERE '.length) ?? '[]') as string[];
    expect(paths).toHaveLength(4);
    for (const path of paths) expect(path.startsWith(repo.dir)).toBe(false);
  });
}, 60_000);
