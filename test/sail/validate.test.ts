// The validate stage holds the machine's gate lock for a broad selection of tests, tells the gate it spawns who holds it,
// and runs a narrow selection of short test files without the lock.
import { expect, test } from 'bun:test';
import { chmodSync, copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OWN_PACKAGE } from '../helpers/own-sail';
import { withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '../..');
const VALIDATE = join(ROOT, 'packages/sail-workflows/stages/validate/validate.mjs');

/** The stub's answer to `scripts/affected-tests.ts --list`: six test files, a broad selection. */
const BROAD_LIST = `if [ "$1" = "scripts/affected-tests.ts" ]; then printf 'test/a1.test.ts\\ntest/a2.test.ts\\ntest/a3.test.ts\\ntest/a4.test.ts\\ntest/a5.test.ts\\ntest/a6.test.ts\\n'; exit 0; fi\n`;

/** Commits this checkout's scripts/full-suite.ts into `repo` and records `timings` where scripts/test.ts does. */
function narrowRepo(repo: { dir: string; git: (...args: string[]) => string }, timings: Record<string, number>) {
  mkdirSync(join(repo.dir, 'scripts'));
  copyFileSync(join(ROOT, 'scripts/full-suite.ts'), join(repo.dir, 'scripts/full-suite.ts'));
  repo.git('add', 'scripts/full-suite.ts');
  repo.git('commit', '-m', 'full-suite');
  writeFileSync(join(repo.dir, '.git/sail-test-timings.json'), JSON.stringify({ version: 1, files: timings }));
}

const narrowLine = (count: number) =>
  `validate: ${count} affected test file(s), none over 60 s when last run, so the gate runs without the machine's test lock\n`;

test("validate's gate child sees SAIL_GATE_LOCK_HOLDER equal to the pid in the lock's holder file", async () => {
  await withTempRepo(async (repo) => {
    const tmp = join(repo.home, 'tmp');
    mkdirSync(tmp);
    const seen = join(repo.home, 'seen');
    const stub = join(repo.home, 'bun-stub.sh');
    writeFileSync(
      stub,
      `#!/bin/sh\n${BROAD_LIST}if [ "$1 $2" = "run gate" ]; then\n  printf '%s\\n%s' "$SAIL_GATE_LOCK_HOLDER" "$(cat "$SAIL_HOME/sail-validate.lock/holder")" > ${JSON.stringify(seen)}\nfi\nexit 0\n`,
    );
    chmodSync(stub, 0o755);
    const child = Bun.spawn([process.execPath, join(ROOT, 'packages/sail-workflows/stages/validate/validate.mjs')], {
      cwd: repo.dir,
      env: {
        ...repo.env,
        SAIL_HOME: tmp,
        SAIL_BUN: stub,
        SAIL_CONFIG: join(ROOT, '.sail/project.yaml'),
        SAIL_PACKAGE: OWN_PACKAGE,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect(err).toBe('');
    expect(code).toBe(0);
    const verdict = JSON.parse(out);
    expect(verdict.verify.ok).toBe(true);
    const [env, holder] = readFileSync(seen, 'utf8').split('\n');
    expect(env).toBe(String(child.pid));
    expect(holder).toBe(`${child.pid} ${repo.dir}`);
  });
});

test('validate waits without a cap for another holder, printing its wait line, and frees the lock on exit', async () => {
  await withTempRepo(async (repo) => {
    const tmp = join(repo.home, 'tmp');
    mkdirSync(join(tmp, 'sail-validate.lock'), { recursive: true });
    const holder = Bun.spawn(['sleep', '30']);
    writeFileSync(join(tmp, 'sail-validate.lock/holder'), `${holder.pid} /elsewhere\n`);
    const stub = join(repo.home, 'bun-stub.sh');
    writeFileSync(stub, `#!/bin/sh\n${BROAD_LIST}exit 0\n`);
    chmodSync(stub, 0o755);
    const child = Bun.spawn([process.execPath, join(ROOT, 'packages/sail-workflows/stages/validate/validate.mjs')], {
      cwd: repo.dir,
      env: {
        ...repo.env,
        SAIL_HOME: tmp,
        SAIL_BUN: stub,
        SAIL_CONFIG: join(ROOT, '.sail/project.yaml'),
        SAIL_PACKAGE: OWN_PACKAGE,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    const err = new Response(child.stderr).text();
    await Bun.sleep(2500);
    expect(child.exitCode).toBeNull();
    holder.kill();
    await holder.exited;
    expect(await child.exited).toBe(0);
    expect(await err).toBe('validate: waiting for the validation in /elsewhere\n');
    expect(await Bun.file(join(tmp, 'sail-validate.lock')).exists()).toBe(false);
  });
});

test('validate says a head it validated before already passed its tests, and says nothing once the head moves', async () => {
  await withTempRepo(async (repo) => {
    const tmp = join(repo.home, 'tmp');
    mkdirSync(tmp);
    const stub = join(repo.home, 'bun-stub.sh');
    writeFileSync(stub, '#!/bin/sh\necho gate passed\nexit 0\n');
    chmodSync(stub, 0o755);
    const tailOf = () => {
      const run = Bun.spawnSync(
        [process.execPath, join(ROOT, 'packages/sail-workflows/stages/validate/validate.mjs')],
        {
          cwd: repo.dir,
          env: {
            ...repo.env,
            SAIL_HOME: tmp,
            SAIL_BUN: stub,
            SAIL_CONFIG: join(ROOT, '.sail/project.yaml'),
            SAIL_PACKAGE: OWN_PACKAGE,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      expect(run.exitCode).toBe(0);
      return JSON.parse(run.stdout.toString()).verify.tail.trim();
    };
    const commit = (name: string) => {
      writeFileSync(join(repo.dir, name), `${name}\n`);
      repo.git('add', name);
      repo.git('commit', '-m', name);
      return repo.git('rev-parse', 'HEAD').slice(0, 12);
    };
    const head = commit('one.txt');
    expect(tailOf()).toBe('gate passed');
    expect(tailOf()).toBe(
      `validate: ${head} already passed the affected tests when it was validated before, and nothing changed since, so none ran again. CI's verify runs the full suite before a merge.\n\ngate passed`,
    );
    commit('two.txt');
    expect(tailOf()).toBe('gate passed');
  });
});

test("validate's output says the gate left the copiers to CI's verify, and adds nothing when the log has no such line", async () => {
  await withTempRepo(async (repo) => {
    const tmp = join(repo.home, 'tmp');
    mkdirSync(tmp);
    const line =
      "affected tests: 1 file. The 40 tests that copy .sail/ are left to CI's verify, because .sail/project.yaml changed";
    const tailWith = (body: string) => {
      const stub = join(repo.home, 'bun-stub.sh');
      writeFileSync(stub, `#!/bin/sh\n${body}\nexit 0\n`);
      chmodSync(stub, 0o755);
      const run = Bun.spawnSync(
        [process.execPath, join(ROOT, 'packages/sail-workflows/stages/validate/validate.mjs')],
        {
          cwd: repo.dir,
          env: {
            ...repo.env,
            SAIL_HOME: tmp,
            SAIL_BUN: stub,
            SAIL_CONFIG: join(ROOT, '.sail/project.yaml'),
            SAIL_PACKAGE: OWN_PACKAGE,
          },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      expect(run.exitCode).toBe(0);
      const { verify } = JSON.parse(run.stdout.toString());
      expect(verify.ok).toBe(true);
      return verify.tail as string;
    };
    writeFileSync(join(repo.dir, 'one.txt'), 'one\n');
    repo.git('add', 'one.txt');
    repo.git('commit', '-m', 'one');
    const withLine = tailWith(
      `echo "${line}" >&2\nfor i in $(seq 1 100); do echo "filler $i" >&2; done\necho gate passed >&2`,
    );
    expect(withLine.startsWith(`validate: ${line}\n`)).toBe(true);
    expect(withLine).toContain('filler 100');
    expect(withLine).not.toContain('filler 1\n');
    writeFileSync(join(repo.dir, 'two.txt'), 'two\n');
    repo.git('add', 'two.txt');
    repo.git('commit', '-m', 'two');
    expect(tailWith('echo "affected tests: 2 files" >&2\necho gate passed >&2').trim()).toBe(
      'affected tests: 2 files\ngate passed',
    );
  });
});

const NAME = "it's `quoted` $(odd) [x] a|b works";

/** Runs validate against a gate that fails `names` in test/long.test.ts, its reruns answered by `named` (with -t) and a 30 s sleep (without). */
async function longFile(names: string[], named: { out: string; code: number }) {
  return await withTempRepo(async (repo) => {
    const tmp = join(repo.home, 'tmp');
    mkdirSync(tmp);
    const gateOut = join(repo.home, 'gate.out');
    const namedOut = join(repo.home, 'named.out');
    const calls = join(repo.home, 'calls');
    writeFileSync(gateOut, `test/long.test.ts:\n${names.map((name) => `(fail) ${name} [1.00ms]\n`).join('')}`);
    writeFileSync(namedOut, named.out);
    const stub = join(repo.home, 'bun-stub.sh');
    writeFileSync(
      stub,
      `#!/bin/sh
if [ "$1 $2" = "run gate" ]; then cat ${JSON.stringify(gateOut)}; exit 1; fi
if [ "$1" = "scripts/test.ts" ]; then
  printf '%s\\n' "$*" >> ${JSON.stringify(calls)}
  case " $* " in
    *" -t "*) cat ${JSON.stringify(namedOut)}; exit ${named.code} ;;
    *) exec sleep 30 ;;
  esac
fi
exit 0
`,
    );
    chmodSync(stub, 0o755);
    const run = Bun.spawnSync([process.execPath, join(ROOT, 'packages/sail-workflows/stages/validate/validate.mjs')], {
      cwd: repo.dir,
      env: {
        ...repo.env,
        SAIL_HOME: tmp,
        SAIL_BUN: stub,
        SAIL_RERUN_SECONDS: '2',
        SAIL_CONFIG: join(ROOT, '.sail/project.yaml'),
        SAIL_PACKAGE: OWN_PACKAGE,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    let recorded: string[] = [];
    try {
      recorded = readFileSync(calls, 'utf8').split('\n').filter(Boolean);
    } catch {}
    if (run.stdout.length === 0) throw new Error(run.stderr.toString());
    return { code: run.exitCode, verdict: JSON.parse(run.stdout.toString()), calls: recorded };
  });
}

test('validate judges a failing test of a long file flaky from a rerun by name, which outlasts no limit', async () => {
  const { namePattern } = await import(join(ROOT, 'packages/sail-workflows/lib/test-failures.mjs'));
  const { code, verdict, calls } = await longFile([NAME], { out: ' 1 pass\n 0 fail\n', code: 0 });
  expect(code).toBe(0);
  expect(verdict.ok).toBe(true);
  expect(verdict.verify.failures).toEqual([{ test: NAME, file: 'test/long.test.ts', verdict: 'flaky' }]);
  expect(calls).toEqual([`scripts/test.ts test/long.test.ts -t ${namePattern([NAME])}`]);
});

test('validate judges a test its named rerun fails again a change of the branch', async () => {
  const { code, verdict } = await longFile([NAME], {
    out: `test/long.test.ts:\n(fail) ${NAME} [1.00ms]\n 0 pass\n 1 fail\n`,
    code: 1,
  });
  expect(code).toBe(1);
  expect(verdict.ok).toBe(false);
  expect(verdict.verify.failures).toEqual([{ test: NAME, file: 'test/long.test.ts', verdict: 'change' }]);
});

test('validate clears no test from a named rerun that ran fewer tests than it asked for, and runs the whole file again', async () => {
  const { code, verdict, calls } = await longFile(['first one', 'second one'], { out: ' 1 pass\n 0 fail\n', code: 0 });
  expect(code).toBe(1);
  expect(verdict.verify.failures.map((each: { verdict: string }) => each.verdict)).toEqual(['change', 'change']);
  expect(calls).toHaveLength(2);
  expect(calls[0]).toContain(' -t ');
  expect(calls[1]).toBe('scripts/test.ts test/long.test.ts');
});

test('namePattern matches a name holding regex characters, and ranCount adds the last pass and fail counts', async () => {
  const { namePattern, ranCount } = await import(join(ROOT, 'packages/sail-workflows/lib/test-failures.mjs'));
  expect(new RegExp(namePattern([NAME])).test(NAME)).toBe(true);
  expect(namePattern(['a > b'])).toBe('^(?:a.+b)$');
  expect(namePattern(['a', 'b'])).toBe('^(?:a|b)$');
  expect(ranCount(' 3 pass\n 1 fail\n')).toBe(4);
  expect(ranCount('nothing\n')).toBeUndefined();
});

/** Runs validate in `repo` against `stub`, with another process holding the lock when `held`; resolves with what it printed. */
async function runValidate(repo: { dir: string; home: string; env: Record<string, string> }, stub: string) {
  const tmp = join(repo.home, 'tmp');
  const child = Bun.spawn([process.execPath, VALIDATE], {
    cwd: repo.dir,
    env: {
      ...repo.env,
      SAIL_HOME: tmp,
      SAIL_BUN: stub,
      SAIL_CONFIG: join(ROOT, '.sail/project.yaml'),
      SAIL_PACKAGE: OWN_PACKAGE,
    },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out, err, code, pid: child.pid };
}

/** A stub whose `--list` answers `list` (or fails), and whose gate records the lock variable and holder file. */
function listStub(repo: { home: string }, list: string, extra = '') {
  const stub = join(repo.home, 'bun-stub.sh');
  const seen = join(repo.home, 'seen');
  writeFileSync(
    stub,
    `#!/bin/sh
if [ "$1" = "scripts/affected-tests.ts" ]; then ${list}; fi
if [ "$1 $2" = "run gate" ]; then
  printf '%s\\n%s' "$SAIL_GATE_LOCK_HOLDER" "$(cat "$SAIL_HOME/sail-validate.lock/holder" 2>/dev/null)" > ${JSON.stringify(seen)}
  ${extra}
fi
exit 0
`,
  );
  chmodSync(stub, 0o755);
  return { stub, seen };
}

test('a validate with one affected test file finishes while another process holds the lock', async () => {
  await withTempRepo(async (repo) => {
    const tmp = join(repo.home, 'tmp');
    mkdirSync(join(tmp, 'sail-validate.lock'), { recursive: true });
    const holder = Bun.spawn(['sleep', '30']);
    try {
      writeFileSync(join(tmp, 'sail-validate.lock/holder'), `${holder.pid} /elsewhere\n`);
      narrowRepo(repo, { 'test/one.test.ts': 400 });
      const { stub, seen } = listStub(repo, 'echo test/one.test.ts; exit 0');
      const { err, code } = await runValidate(repo, stub);
      expect(code).toBe(0);
      expect(err).toBe(narrowLine(1));
      expect(readFileSync(seen, 'utf8')).toBe(`\n${holder.pid} /elsewhere`);
      expect(readFileSync(join(tmp, 'sail-validate.lock/holder'), 'utf8')).toBe(`${holder.pid} /elsewhere\n`);
    } finally {
      holder.kill();
    }
  });
});

for (const [name, timings, list] of [
  ['a recorded timing over 60 s', { 'test/one.test.ts': 60_001 }, 'echo test/one.test.ts; exit 0'],
  ['no recorded timing', {}, 'echo test/one.test.ts; exit 0'],
  ['a list command that fails', { 'test/one.test.ts': 400 }, 'exit 1'],
] as const) {
  test(`a validate takes the lock for ${name}`, async () => {
    await withTempRepo(async (repo) => {
      mkdirSync(join(repo.home, 'tmp'));
      narrowRepo(repo, { ...timings });
      const { stub, seen } = listStub(repo, list);
      const { err, code, pid } = await runValidate(repo, stub);
      expect(code).toBe(0);
      expect(err).not.toContain('without the machine');
      expect(readFileSync(seen, 'utf8')).toBe(`${pid}\n${pid} ${repo.dir}`);
    });
  });
}

test('a narrow validate reruns its failing file without the lock', async () => {
  await withTempRepo(async (repo) => {
    const tmp = join(repo.home, 'tmp');
    mkdirSync(join(tmp, 'sail-validate.lock'), { recursive: true });
    const holder = Bun.spawn(['sleep', '30']);
    try {
      writeFileSync(join(tmp, 'sail-validate.lock/holder'), `${holder.pid} /elsewhere\n`);
      narrowRepo(repo, { 'test/one.test.ts': 400 });
      const reran = join(repo.home, 'reran');
      const stub = join(repo.home, 'bun-stub.sh');
      writeFileSync(
        stub,
        `#!/bin/sh
if [ "$1" = "scripts/affected-tests.ts" ]; then echo test/one.test.ts; exit 0; fi
if [ "$1 $2" = "run gate" ]; then printf 'test/one.test.ts:\\n(fail) one fails\\n'; exit 1; fi
if [ "$1" = "scripts/test.ts" ]; then printf '%s|%s' "$SAIL_GATE_LOCK_HOLDER" "$*" >> ${JSON.stringify(reran)}; exit 0; fi
exit 0
`,
      );
      chmodSync(stub, 0o755);
      const { out, code } = await runValidate(repo, stub);
      expect(code).toBe(0);
      expect(JSON.parse(out).verify.failures).toEqual([
        { test: 'one fails', file: 'test/one.test.ts', verdict: 'flaky' },
      ]);
      expect(readFileSync(reran, 'utf8').startsWith('|scripts/test.ts test/one.test.ts')).toBe(true);
    } finally {
      holder.kill();
    }
  });
});

const TIMEOUT_LINE = 'validate: the gate outlasted 1 s and was stopped';

/**
 * Runs validate against a gate that prints a failing `test/long.test.ts` test and then hangs past SAIL_GATE_SECONDS.
 * The rerun by name passes unless `rerun` is 'fail'; with `base`, the same test also fails in the merge-base worktree.
 */
async function stoppedGate(rerun: 'pass' | 'fail', base = false) {
  return await withTempRepo(async (repo) => {
    mkdirSync(join(repo.home, 'tmp'));
    if (base) {
      mkdirSync(join(repo.dir, 'test'));
      writeFileSync(join(repo.dir, 'test/long.test.ts'), '// long\n');
      repo.git('add', 'test/long.test.ts');
      repo.git('commit', '-m', 'long test');
      repo.git('update-ref', 'refs/remotes/origin/staging', 'HEAD');
      writeFileSync(join(repo.dir, 'branch.txt'), 'branch\n');
      repo.git('add', 'branch.txt');
      repo.git('commit', '-m', 'branch');
    }
    const stub = join(repo.home, 'bun-stub.sh');
    writeFileSync(
      stub,
      `#!/bin/sh
if [ "$1 $2" = "run gate" ]; then printf 'test/long.test.ts:\\n(fail) slow one [1.00ms]\\n'; exec sleep 30; fi
if [ "$1" = "scripts/test.ts" ]; then
  if [ -f .git ] || [ ${rerun} = fail ]; then printf 'test/long.test.ts:\\n(fail) slow one [1.00ms]\\n 0 pass\\n 1 fail\\n'; exit 1; fi
  printf ' 1 pass\\n 0 fail\\n'; exit 0
fi
exit 0
`,
    );
    chmodSync(stub, 0o755);
    const run = Bun.spawnSync([process.execPath, VALIDATE], {
      cwd: repo.dir,
      env: {
        ...repo.env,
        SAIL_HOME: join(repo.home, 'tmp'),
        SAIL_BUN: stub,
        SAIL_GATE_SECONDS: '1',
        SAIL_RERUN_SECONDS: '5',
        SAIL_CONFIG: join(ROOT, '.sail/project.yaml'),
        SAIL_PACKAGE: OWN_PACKAGE,
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (run.stdout.length === 0) throw new Error(run.stderr.toString());
    return { code: run.exitCode, err: run.stderr.toString(), verdict: JSON.parse(run.stdout.toString()) };
  });
}

// Skipped: with SAIL_GATE_SECONDS at 1, a full-suite run under load stops the stub gate before it prints its failing
// test, so these fail there and pass alone. Re-enable once stoppedGate waits for the stub's output instead of a clock.
test.skip('validate marks a gate stopped at its limit timed out and leads its tail with the timeout line', async () => {
  const { code, err, verdict } = await stoppedGate('pass');
  expect(code).toBe(1);
  expect(verdict.ok).toBe(false);
  expect(verdict.verify.timedOut).toBe(true);
  expect(verdict.verify.exitCode).toBe(-1);
  expect(verdict.verify.tail.split('\n')[0]).toBe(TIMEOUT_LINE);
  expect(verdict.verify.tail).toContain('(fail) slow one');
  expect(verdict.verify.tail.split(TIMEOUT_LINE)).toHaveLength(2);
  expect(err).toContain(TIMEOUT_LINE);
});

// Skipped: with SAIL_GATE_SECONDS at 1, a full-suite run under load stops the stub gate before it prints its failing
// test, so these fail there and pass alone. Re-enable once stoppedGate waits for the stub's output instead of a clock.
test.skip("validate judges a stopped gate's failing test flaky, change or base", async () => {
  const flaky = await stoppedGate('pass');
  expect(flaky.verdict.verify.failures).toEqual([{ test: 'slow one', file: 'test/long.test.ts', verdict: 'flaky' }]);
  expect(flaky.verdict.baseRed).toBe(false);
  const change = await stoppedGate('fail');
  expect(change.verdict.verify.failures).toEqual([{ test: 'slow one', file: 'test/long.test.ts', verdict: 'change' }]);
  expect(change.verdict.baseRed).toBe(false);
  const base = await stoppedGate('fail', true);
  expect(base.verdict.verify.failures).toEqual([{ test: 'slow one', file: 'test/long.test.ts', verdict: 'base' }]);
  expect(base.verdict.baseRed).toBe(true);
});

// Skipped: with SAIL_GATE_SECONDS at 1, a full-suite run under load stops the stub gate before it prints its failing
// test, so these fail there and pass alone. Re-enable once stoppedGate waits for the stub's output instead of a clock.
test.skip('a stopped gate whose failures are all flaky still fails the validation', async () => {
  const { code, verdict } = await stoppedGate('pass');
  expect(verdict.verify.failures.map((each: { verdict: string }) => each.verdict)).toEqual(['flaky']);
  expect(code).toBe(1);
  expect(verdict.ok).toBe(false);
});

test('a gate that exits 1 without a stop is not timed out and keeps its tail', async () => {
  const { verdict } = await longFile([NAME], { out: ' 1 pass\n 0 fail\n', code: 0 });
  expect(verdict.verify.timedOut).toBe(false);
  expect(verdict.verify.tail).not.toContain('outlasted');
});

test('a gate command bound as gate runs by sh -c in place of bun run gate, and its output is shown with no failing test', async () => {
  await withTempRepo(async (repo) => {
    const tmp = join(repo.home, 'tmp');
    mkdirSync(tmp);
    // The Bun stub fails anything it is asked: neither `bun run gate` nor the affected-tests list may run.
    const stub = join(repo.home, 'bun-stub.sh');
    writeFileSync(stub, '#!/bin/sh\necho "bun $*" >&2\nexit 9\n');
    chmodSync(stub, 0o755);
    const validate = (gate: string) => {
      const input = join(repo.home, 'gate');
      writeFileSync(input, gate);
      const ran = Bun.spawnSync([process.execPath, VALIDATE], {
        cwd: repo.dir,
        env: {
          ...repo.env,
          SAIL_HOME: tmp,
          SAIL_BUN: stub,
          SAIL_CONFIG: join(ROOT, '.sail/project.yaml'),
          SAIL_PACKAGE: OWN_PACKAGE,
          INPUT_GATE: input,
        },
      });
      return { code: ran.exitCode, stderr: ran.stderr.toString(), verdict: JSON.parse(ran.stdout.toString()) };
    };
    const passed = validate('echo checked by make');
    expect(passed.code).toBe(0);
    expect(passed.verdict).toMatchObject({ ok: true, verify: { ok: true, exitCode: 0, failures: [] } });
    expect(passed.stderr).toContain('checked by make');
    expect(passed.stderr).not.toContain('bun ');
    const failed = validate("echo 'lint: one error' >&2; exit 2");
    expect(failed.code).toBe(1);
    expect(failed.verdict).toMatchObject({ ok: false, verify: { ok: false, exitCode: 2, failures: [] } });
    expect(failed.verdict.verify.tail).toContain('lint: one error');
    // Bun's failure lines in its output are not read: no test runs again, nothing is judged, and the gate runs with no
    // lock: no holder in its environment, and no lock folder under SAIL_HOME.
    const bunLike = validate(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the shell's parameter expansion, not a template's.
      'printf \'test/a.test.ts:\\n(fail) a test [1.00ms]\\n\'; echo "holder=${SAIL_GATE_LOCK_HOLDER:-none}"; exit 1',
    );
    expect(bunLike.code).toBe(1);
    expect(bunLike.verdict).toMatchObject({ ok: false, verify: { ok: false, exitCode: 1, failures: [] } });
    expect(bunLike.verdict.baseRed).toBe(false);
    expect(bunLike.stderr).toContain('holder=none');
    expect(bunLike.stderr).not.toContain('bun ');
    expect(bunLike.stderr).not.toContain('running 1 failing test');
    expect(readdirSync(tmp)).toEqual([]);
  });
});
