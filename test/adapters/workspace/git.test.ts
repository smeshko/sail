// The git plumbing the Workspace adapters share (D7): every call is non-interactive, a call that can't run or runs too
// long is a failed result rather than a throw, and a remote's URL loses its credentials before anything keys or logs
// it.
import { expect, test } from 'bun:test';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  carriedHead,
  copyTree,
  diffWorkingTree,
  fetchRemote,
  gitSync,
  nonInteractive,
  removeWorktree,
  stripUserinfo,
  sweepEnded,
  workspaceOf,
} from '../../../src/adapters/workspace/git';
import { dropStanding, standingDir, standingPath, takeStanding } from '../../../src/adapters/workspace/standing';
import { writeStatus } from '../../../src/engine/run-dir';
import { PortError } from '../../../src/ports/errors';
import { messageOf, portFailure } from '../../helpers/ports';
import { withTempRepo } from '../../helpers/temp-repo';

test("git never asks: no terminal prompt, no askpass, no credential manager dialog, the caller's ssh kept, and none of a hook's repository variables, but the user's own -c config (review #2.1)", () => {
  const never = { GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS_REQUIRE: 'never', GCM_INTERACTIVE: 'never' };
  const plain = nonInteractive({ HOME: '/home/sail' });
  const own = nonInteractive({
    HOME: '/home/sail',
    GIT_SSH_COMMAND: 'ssh -i key',
    GIT_SSH: '/usr/local/bin/plink',
    GIT_TERMINAL_PROMPT: '1',
    GIT_ASKPASS: '/usr/local/bin/askpass',
    SSH_ASKPASS: '/usr/local/bin/askpass',
    SSH_ASKPASS_REQUIRE: 'force',
  });
  const hooked = nonInteractive({
    HOME: '/home/sail',
    GIT_DIR: '/clone/.git',
    GIT_WORK_TREE: '/clone',
    GIT_INDEX_FILE: '/clone/.git/index',
    GIT_COMMON_DIR: '/clone/.git',
    GIT_OBJECT_DIRECTORY: '/clone/.git/objects',
    GIT_ALTERNATE_OBJECT_DIRECTORIES: '/elsewhere/objects',
    GIT_PREFIX: 'src/',
  });
  // The user's own `-c` config, which git keeps when it enters another repository too.
  const configured = nonInteractive({
    HOME: '/home/sail',
    GIT_CONFIG_PARAMETERS: "'safe.directory'='*'",
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'url.https://mirror/.insteadOf',
    GIT_CONFIG_VALUE_0: 'https://origin/',
  });
  expect({ plain, own, hooked, configured }).toEqual({
    plain: { HOME: '/home/sail', ...never },
    own: {
      HOME: '/home/sail',
      GIT_SSH_COMMAND: 'ssh -i key',
      GIT_SSH: '/usr/local/bin/plink',
      SSH_ASKPASS: '/usr/local/bin/askpass',
      ...never,
    },
    hooked: { HOME: '/home/sail', ...never },
    configured: {
      HOME: '/home/sail',
      GIT_CONFIG_PARAMETERS: "'safe.directory'='*'",
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'url.https://mirror/.insteadOf',
      GIT_CONFIG_VALUE_0: 'https://origin/',
      ...never,
    },
  });
});

test("a git call in a directory that is not there, or one that outruns its timeout, is a failed result and no throw, naming its subcommand past any -c, and one given no env runs with this process's (review #2.7)", async () => {
  await withTempRepo(async (repo) => {
    const missing = gitSync(join(repo.dir, 'missing'), ['status'], repo.env);
    // An alias that sleeps stands in for a git call that hangs.
    const slow = gitSync(repo.dir, ['-c', 'alias.wait=!sleep 5', 'wait'], repo.env, 200);
    // With no env, git runs with this process's own.
    const ran = gitSync(repo.dir, ['rev-parse', '--is-inside-work-tree']);
    expect({
      missing: missing.code,
      slow: { code: slow.code, said: slow.stderr.startsWith('git wait timed out after 200 ms') },
      ran: { code: ran.code, stdout: ran.stdout },
    }).toEqual({ missing: -1, slow: { code: -1, said: true }, ran: { code: 0, stdout: 'true\n' } });
  });
});

test("a fetch whose signal aborts while it waits to retry a lost ref lock is stopped there: no further git starts, and the error keeps git's message (review R1-1)", async () => {
  await withTempRepo(async (repo) => {
    // A git that always loses the ref lock, and counts its calls.
    const bin = join(repo.dir, 'stub-bin');
    const calls = join(repo.dir, 'calls');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/sh\necho "$*" >> '${calls}'\necho "error: cannot lock ref 'refs/remotes/origin/main': is at a but expected b" >&2\nexit 1\n`,
      { mode: 0o755 },
    );
    const env = { ...repo.env, PATH: `${bin}:${repo.env.PATH ?? ''}` };
    const counted = () => (existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean).length : 0);
    const controller = new AbortController();
    const fetching = fetchRemote(repo.dir, 'origin', env, 10_000, controller.signal).then(
      () => 'fetched',
      (error: unknown) => (error as Error).message,
    );
    // Abort inside the first wait: the first try has run, and the next is 250 ms off.
    while (counted() === 0) await Bun.sleep(5);
    await Bun.sleep(50);
    controller.abort();
    const said = await fetching;
    await Bun.sleep(300);
    expect({ said, calls: counted() }).toEqual({
      said: "workspace.create: git fetch origin stopped: error: cannot lock ref 'refs/remotes/origin/main': is at a but expected b",
      calls: 1,
    });
  });
});

test("a remote's URL keys and logs without its credentials, and any other URL as it is", () => {
  const urls = [
    'https://user:token@github.com/o/r.git',
    'https://token@github.com/o/r',
    'ssh://git@github.com/o/r.git',
    'git@github.com:o/r.git',
    'https://github.com/o/r.git',
    '/srv/git/r.git',
  ];
  expect(urls.map(stripUserinfo)).toEqual([
    'https://github.com/o/r.git',
    'https://github.com/o/r',
    'ssh://github.com/o/r.git',
    'git@github.com:o/r.git',
    'https://github.com/o/r.git',
    '/srv/git/r.git',
  ]);
});

test('a sweep reports every thrown removal reason in path order, including a ref failure after removal', async () => {
  await withTempRepo(async (repo) => {
    const runsDir = join(repo.dir, 'runs');
    for (const name of ['z', 'a', 'm', 'b', 'c']) {
      const runDir = join(runsDir, name);
      mkdirSync(join(runDir, 'workspace'), { recursive: true });
      writeStatus(runDir, 'completed');
    }
    let swept: unknown;
    try {
      swept = sweepEnded(runsDir, (runDir) => {
        const name = runDir.slice(runDir.lastIndexOf('/') + 1);
        if (name === 'a') throw new Error('plain failure');
        if (name === 'm') throw 'non-error failure';
        if (name === 'z') {
          rmSync(join(runDir, 'workspace'), { recursive: true });
          throw new PortError('workspace', 'sweep', 'unavailable', 'its commits were not kept');
        }
      });
    } catch (error) {
      swept = messageOf(error);
    }
    expect(swept).toEqual({
      paths: [join(runsDir, 'b/workspace'), join(runsDir, 'c/workspace')],
      failed: [
        { path: join(runsDir, 'a/workspace'), reason: 'plain failure' },
        { path: join(runsDir, 'm/workspace'), reason: 'non-error failure' },
        { path: join(runsDir, 'z/workspace'), reason: 'its commits were not kept' },
      ],
    });
    expect(existsSync(join(runsDir, 'z/workspace'))).toBe(false);
  });
});

test('a sweep sorts removed and failed paths in the same code-unit order for mixed-case run ids', async () => {
  await withTempRepo(async (repo) => {
    const runsDir = join(repo.dir, 'runs');
    for (const name of ['XYZ-1', 'pr-167', 'XYZ-2', 'pr-168']) {
      const runDir = join(runsDir, name);
      mkdirSync(join(runDir, 'workspace'), { recursive: true });
      writeStatus(runDir, 'completed');
    }
    const swept = sweepEnded(runsDir, (runDir) => {
      if (runDir.endsWith('XYZ-2') || runDir.endsWith('pr-168')) throw new Error('kept');
    });
    expect(swept.paths).toEqual(['XYZ-1', 'pr-167'].map((name) => join(runsDir, name, 'workspace')));
    expect(swept.failed.map(({ path }) => path)).toEqual(
      ['XYZ-2', 'pr-168'].map((name) => join(runsDir, name, 'workspace')),
    );
  });
});

test('a sweep of a missing runs directory resolves with no paths or failures', async () => {
  await withTempRepo(async (repo) => {
    expect(
      sweepEnded(join(repo.dir, 'missing'), () => {
        throw new Error('unexpected removal');
      }),
    ).toEqual({
      paths: [],
      failed: [],
    });
  });
});

test('a diff over <rev>... or <rev>...HEAD whose rev shares no commit with HEAD is invalid, saying so, while <rev> alone diffs', async () => {
  await withTempRepo(async (repo) => {
    const orphan = repo.git('commit-tree', repo.git('rev-parse', 'HEAD^{tree}'), '-m', 'unrelated');
    const refused = (range: string) => {
      try {
        diffWorkingTree(repo.dir, range, repo.env);
        return 'diffed';
      } catch (error) {
        return { failure: portFailure(error), said: messageOf(error).includes('share no commit') };
      }
    };
    const invalid = { failure: { port: 'workspace', op: 'diff', code: 'invalid' }, said: true };
    expect({
      withHead: refused(`${orphan}...HEAD`),
      bare: refused(`${orphan}...`),
      alone: refused(orphan),
    }).toEqual({ withHead: invalid, bare: invalid, alone: 'diffed' });
  });
});

test("a diff keeps git's a/ and b/ prefixes, a new file's too, whatever the clone's diff.noprefix and diff.mnemonicPrefix say (review R1)", async () => {
  await withTempRepo(async (repo) => {
    writeFileSync(join(repo.dir, 'tracked.md'), 'x\n');
    repo.git('add', 'tracked.md');
    repo.git('commit', '-m', 'tracked');
    writeFileSync(join(repo.dir, 'tracked.md'), 'y\n');
    writeFileSync(join(repo.dir, 'new.md'), 'new\n');
    const headers = (key: string) => {
      repo.git('config', key, 'true');
      const lines = diffWorkingTree(repo.dir, 'HEAD', repo.env)
        .patch.split('\n')
        .filter((line) => /^(diff --git|--- |\+\+\+ )/.test(line));
      repo.git('config', '--unset', key);
      return lines;
    };
    const expected = [
      'diff --git a/tracked.md b/tracked.md',
      '--- a/tracked.md',
      '+++ b/tracked.md',
      'diff --git a/new.md b/new.md',
      '--- /dev/null',
      '+++ b/new.md',
    ];
    expect({ noprefix: headers('diff.noprefix'), mnemonic: headers('diff.mnemonicPrefix') }).toEqual({
      noprefix: expected,
      mnemonic: expected,
    });
  });
});

test.skipIf(process.getuid?.() === 0)(
  'a workspace that survives its removal, under a read-only run directory, is unavailable, naming the path, and stays on disk',
  async () => {
    await withTempRepo(async (repo) => {
      const runDir = join(repo.dir, 'run');
      const workspace = join(runDir, 'workspace');
      mkdirSync(workspace, { recursive: true });
      writeFileSync(join(workspace, 'file.txt'), 'kept\n');
      chmodSync(runDir, 0o555);
      let error: unknown;
      try {
        removeWorktree(repo.dir, runDir, 'release', repo.env);
      } catch (thrown) {
        error = thrown;
      } finally {
        chmodSync(runDir, 0o755);
      }
      expect({
        failure: portFailure(error),
        named: messageOf(error).includes(workspace),
        onDisk: existsSync(workspace),
      }).toEqual({ failure: { port: 'workspace', op: 'release', code: 'unavailable' }, named: true, onDisk: true });
    });
  },
);

test.skipIf(process.getuid?.() === 0)(
  'a linked workspace that cannot be unlinked is unavailable, naming the path, and the link stays',
  () => {
    const root = mkdtempSync(join(tmpdir(), 'sail-unlink-'));
    try {
      const runDir = join(root, 'run');
      mkdirSync(runDir);
      const target = join(root, 'elsewhere');
      mkdirSync(target);
      const link = join(runDir, 'workspace');
      symlinkSync(target, link);
      chmodSync(runDir, 0o555);
      let error: unknown;
      try {
        removeWorktree(root, runDir, 'release');
      } catch (thrown) {
        error = thrown;
      } finally {
        chmodSync(runDir, 0o755);
      }
      expect(portFailure(error)).toEqual({ port: 'workspace', op: 'release', code: 'unavailable' });
      expect(messageOf(error)).toContain(link);
      expect(messageOf(error)).toContain('EACCES');
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test('copyTree keeps an executable blob executable and a symlink a symlink, skips a submodule, and reads the commit rather than the working tree', async () => {
  await withTempRepo(async (repo) => {
    mkdirSync(join(repo.dir, 'tree'));
    writeFileSync(join(repo.dir, 'tree', 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(repo.dir, 'tree', 'plain.txt'), 'plain\n');
    writeFileSync(join(repo.dir, 'tree', 'bytes.bin'), new Uint8Array([0, 255, 10, 128]));
    symlinkSync('plain.txt', join(repo.dir, 'tree', 'link'));
    repo.git('add', 'tree');
    repo.git('update-index', '--add', '--cacheinfo', `160000,${repo.git('rev-parse', 'HEAD')},tree/sub`);
    repo.git('commit', '-q', '-m', 'a tree');
    const sha = repo.git('rev-parse', 'HEAD');
    writeFileSync(join(repo.dir, 'tree', 'plain.txt'), 'edited\n');
    const into = mkdtempSync(join(tmpdir(), 'sail-copy-tree-'));
    try {
      copyTree(repo.dir, sha, ['tree'], into, repo.env);
      expect({
        exec: (statSync(join(into, 'tree', 'run.sh')).mode & 0o111) !== 0,
        plainExec: (statSync(join(into, 'tree', 'plain.txt')).mode & 0o111) !== 0,
        plain: readFileSync(join(into, 'tree', 'plain.txt'), 'utf8'),
        link: readlinkSync(join(into, 'tree', 'link')),
        isLink: lstatSync(join(into, 'tree', 'link')).isSymbolicLink(),
        bytes: [...readFileSync(join(into, 'tree', 'bytes.bin'))],
        submodule: existsSync(join(into, 'tree', 'sub')),
      }).toEqual({
        exec: true,
        plainExec: false,
        plain: 'plain\n',
        link: 'plain.txt',
        isLink: true,
        bytes: [0, 255, 10, 128],
        submodule: false,
      });
    } finally {
      rmSync(into, { recursive: true, force: true });
    }
  });
});

test('copyTree copies binary, empty, unterminated and many files byte for byte', async () => {
  await withTempRepo(async (repo) => {
    mkdirSync(join(repo.dir, 'many'));
    const files = new Map<string, Uint8Array>([
      ['many/binary.bin', new Uint8Array([10, 0, 10, 10, 255, 0, 10])],
      ['many/empty.txt', new Uint8Array()],
      ['many/no-newline.txt', new TextEncoder().encode('no final newline')],
    ]);
    for (let i = 0; i < 50; i++) files.set(`many/small-${i}.txt`, new TextEncoder().encode(`file ${i}\n`));
    for (const [name, bytes] of files) writeFileSync(join(repo.dir, name), bytes);
    repo.git('add', 'many');
    repo.git('commit', '-q', '-m', 'many files');
    const sha = repo.git('rev-parse', 'HEAD');
    const into = mkdtempSync(join(tmpdir(), 'sail-copy-tree-'));
    try {
      copyTree(repo.dir, sha, ['many'], into, repo.env);
      const copied = new Map([...files.keys()].map((name) => [name, [...readFileSync(join(into, name))]]));
      expect(copied).toEqual(new Map([...files].map(([name, bytes]) => [name, [...bytes]])));
    } finally {
      rmSync(into, { recursive: true, force: true });
    }
  });
});

test('copyTree of a sha that names no commit is invalid, and copies nothing', async () => {
  await withTempRepo(async (repo) => {
    const into = mkdtempSync(join(tmpdir(), 'sail-copy-tree-'));
    try {
      let error: unknown;
      try {
        copyTree(repo.dir, 'no-such-sha', ['README.md'], into, repo.env);
      } catch (thrown) {
        error = thrown;
      }
      expect({ failure: portFailure(error), copied: existsSync(join(into, 'README.md')) }).toEqual({
        failure: { port: 'workspace', op: 'readTree', code: 'invalid' },
        copied: false,
      });
    } finally {
      rmSync(into, { recursive: true, force: true });
    }
  });
});

// ---- Where a run's workspace is ----

test('workspaceOf reads the header path, prefers run.workspace, defaults to workspace, and refuses a path outside the run directory and standing/', () => {
  const runs = mkdtempSync(join(tmpdir(), 'sail-workspace-of-'));
  try {
    const runDir = join(runs, 'run-a');
    mkdirSync(runDir);
    const run = { runId: 'run-a', runDir };
    expect(workspaceOf(run)).toBe(join(runDir, 'workspace'));

    writeFileSync(join(runDir, 'run.json'), JSON.stringify({ workspace: '../standing/demo-0/workspace' }));
    expect(workspaceOf(run)).toBe(join(runs, 'standing', 'demo-0', 'workspace'));
    expect(workspaceOf({ ...run, workspace: 'workspace' })).toBe(join(runDir, 'workspace'));

    for (const bad of ['../elsewhere/workspace', '../standing/demo-0/deeper/workspace', '/tmp/workspace', 'other']) {
      expect(() => workspaceOf({ ...run, workspace: bad })).toThrow('neither workspace nor a standing');
    }
  } finally {
    rmSync(runs, { recursive: true, force: true });
  }
});

test("carriedHead of a run whose standing workspace another run holds gives the run's ref, not that worktree's HEAD", async () => {
  await withTempRepo((repo) => {
    const base = repo.git('rev-parse', 'HEAD');
    const runs = join(repo.dir, '.sail-runs');
    const dir = standingDir(runs, 'demo', 0);
    const path = standingPath(runs, 'demo', 0);
    const runDir = join(runs, 'run-a');
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, 'run.json'), JSON.stringify({ workspace: '../standing/demo-0/workspace' }));
    mkdirSync(dir, { recursive: true });
    repo.git('worktree', 'add', '--detach', path);
    writeFileSync(join(path, 'other.txt'), 'someone else');
    gitSync(path, ['add', 'other.txt'], repo.env);
    gitSync(path, ['commit', '-qm', 'someone elses'], repo.env);
    const theirs = gitSync(path, ['rev-parse', 'HEAD'], repo.env).stdout.trim();
    repo.git('commit', '--allow-empty', '-qm', 'own');
    const own = repo.git('rev-parse', 'HEAD');
    repo.git('update-ref', 'refs/sail/runs/run-a', own);
    repo.git('reset', '-q', '--hard', base);
    // The worktree descends from base, as does the ref: only the lease tells whose HEAD is whose.
    takeStanding(dir, { runId: 'run-b', runDir: join(runs, 'run-b'), pid: process.pid });
    const run = { runId: 'run-a', runDir };
    expect(carriedHead(repo.dir, run, base, repo.env)).toBe(own);
    expect(own).not.toBe(theirs);

    // While the run holds it, the worktree's own HEAD is the one carried.
    dropStanding(dir, 'run-b');
    takeStanding(dir, { runId: 'run-a', runDir, pid: process.pid });
    expect(carriedHead(repo.dir, run, base, repo.env)).toBe(theirs);
  });
});
