// The validate stage holds the machine's gate lock and tells the gate it spawns who holds it.
import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '../..');

test("validate's gate child sees SAIL_GATE_LOCK_HOLDER equal to the pid in the lock's holder file", async () => {
  await withTempRepo(async (repo) => {
    const tmp = join(repo.home, 'tmp');
    mkdirSync(tmp);
    const seen = join(repo.home, 'seen');
    const stub = join(repo.home, 'bun-stub.sh');
    writeFileSync(
      stub,
      `#!/bin/sh\nif [ "$1 $2" = "run gate" ]; then\n  printf '%s\\n%s' "$SAIL_GATE_LOCK_HOLDER" "$(cat "$SAIL_HOME/sail-validate.lock/holder")" > ${JSON.stringify(seen)}\nfi\nexit 0\n`,
    );
    chmodSync(stub, 0o755);
    const child = Bun.spawn([process.execPath, join(ROOT, '.sail/stages/validate/validate.mjs')], {
      cwd: repo.dir,
      env: { ...repo.env, SAIL_HOME: tmp, SAIL_BUN: stub, SAIL_CONFIG: join(ROOT, '.sail/project.yaml') },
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
    writeFileSync(stub, '#!/bin/sh\nexit 0\n');
    chmodSync(stub, 0o755);
    const child = Bun.spawn([process.execPath, join(ROOT, '.sail/stages/validate/validate.mjs')], {
      cwd: repo.dir,
      env: { ...repo.env, SAIL_HOME: tmp, SAIL_BUN: stub, SAIL_CONFIG: join(ROOT, '.sail/project.yaml') },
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
      const run = Bun.spawnSync([process.execPath, join(ROOT, '.sail/stages/validate/validate.mjs')], {
        cwd: repo.dir,
        env: { ...repo.env, SAIL_HOME: tmp, SAIL_BUN: stub, SAIL_CONFIG: join(ROOT, '.sail/project.yaml') },
        stdout: 'pipe',
        stderr: 'pipe',
      });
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
    const run = Bun.spawnSync([process.execPath, join(ROOT, '.sail/stages/validate/validate.mjs')], {
      cwd: repo.dir,
      env: {
        ...repo.env,
        SAIL_HOME: tmp,
        SAIL_BUN: stub,
        SAIL_RERUN_SECONDS: '2',
        SAIL_CONFIG: join(ROOT, '.sail/project.yaml'),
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
  const { namePattern } = await import(join(ROOT, '.sail/lib/test-failures.mjs'));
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
  const { namePattern, ranCount } = await import(join(ROOT, '.sail/lib/test-failures.mjs'));
  expect(new RegExp(namePattern([NAME])).test(NAME)).toBe(true);
  expect(namePattern(['a > b'])).toBe('^(?:a.+b)$');
  expect(namePattern(['a', 'b'])).toBe('^(?:a|b)$');
  expect(ranCount(' 3 pass\n 1 fail\n')).toBe(4);
  expect(ranCount('nothing\n')).toBeUndefined();
});
