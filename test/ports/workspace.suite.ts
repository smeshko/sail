// The Workspace port suite: what every Workspace adapter must do (D9, D12, ADR-0018, and D2 and D10 of the git-worktree
// plan). The fake runs it in test/adapters/fake/workspace.test.ts, and git-worktree in
// test/adapters/workspace/git-worktree.test.ts, over a clone of a local bare origin. Each case starts from a fresh
// make(), and every event it captures must validate against sail.event.v1 with no key.
import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Status } from '../../src/engine/run-dir';
import type { ProviderEmit, ProviderEvent } from '../../src/events/types';
import {
  Diff,
  LeaseResult,
  Released,
  Repository,
  Swept,
  Workspace,
  WorkspaceCapabilities,
  WorkspaceReleased,
} from '../../src/ports/types';
import type { RunRef, WorkspacePort } from '../../src/ports/workspace';
import {
  type Captured,
  captureEvents,
  eventIssues,
  messageOf,
  parseIssues,
  portFailure,
  settle,
  timed,
} from '../helpers/ports';

/** The repository and runs a suite run works in. */
export interface WorkspaceWorld {
  readonly remote: string;
  /** A ref to create workspaces from. */
  readonly base: string;
  /** The branch `repository()` names, whose tip `base` is. */
  readonly defaultBranch: string;
  /** The commit `base` names. */
  readonly baseSha: string;
  /** The repository whose working tree `readTree()` must not read. */
  readonly repoDir: string;
  /** A file tracked at `base`. */
  readonly tracked: string;
  /** Where run directories are made. */
  readonly runsDir: string;
  /**
   * Makes `<runsDir>/<runId>` with `status` in its STATUS (`running` when left out, none for `'none'`), and returns the
   * run with a pid that is alive, or dead when `alive` is false.
   */
  run(runId: string, status?: Status | 'none', alive?: boolean): Promise<RunRef & { pid: number }>;
  /** Runs git in `cwd`, giving its exit code and trimmed stdout. */
  git(cwd: string, ...args: string[]): { code: number; stdout: string };
  /** Puts `branch` on the remote at a new commit one past `base`, and returns its sha. */
  publishBranch(branch: string): string;
}

export type MakeWorkspace = (emit: ProviderEmit) => Promise<{ adapter: WorkspacePort; world: WorkspaceWorld }>;

const BRANCH = 'sail/FAKE-1';

/** A result without its raw. */
function bare(result: { raw: unknown }): Record<string, unknown> {
  const { raw: _raw, ...rest } = result;
  return rest;
}

/** A workspace's path, branch and base, without its raw: what a test compares, or the rejection `settle()` gave. */
function held(workspace: { path: string; branch: string; baseSha: string } | { rejected: unknown }) {
  return 'rejected' in workspace
    ? workspace
    : { path: workspace.path, branch: workspace.branch, baseSha: workspace.baseSha };
}

/** The pid of a process that stays alive until `stop()`. */
function liveProcess(): { pid: number; stop: () => void } {
  const child = Bun.spawn(['sleep', '30'], { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' });
  return { pid: child.pid, stop: () => child.kill('SIGKILL') };
}

/** Every captured event validates against sail.event.v1 with no key. */
function expectValidEvents(capture: Pick<Captured<ProviderEvent>, 'stamped'>): void {
  expect(eventIssues(capture.stamped())).toEqual([]);
}

export function workspaceSuite(label: string, make: MakeWorkspace, makeStanding?: MakeWorkspace): void {
  const start = async () => {
    const capture = captureEvents();
    return { capture, ...(await make(capture.emit)) };
  };

  test(`${label}: a lease on a free branch is taken, and emits workspace:leased`, async () => {
    const { adapter, world, capture } = await start();
    const result = await adapter.lease(world.remote, BRANCH, await world.run('r1'));
    expect(parseIssues(LeaseResult, result)).toEqual([]);
    expect(result.leased).toBe(true);
    expect(capture.events).toEqual([{ type: 'workspace:leased', remote: world.remote, branch: BRANCH }]);
    expectValidEvents(capture);
  });

  test(`${label}: a second run is refused the leased branch, naming the holder, and the holder renews it`, async () => {
    const { adapter, world, capture } = await start();
    const r1 = await world.run('r1');
    await adapter.lease(world.remote, BRANCH, r1);
    const refused = await adapter.lease(world.remote, BRANCH, await world.run('r2'));
    const renewed = await adapter.lease(world.remote, BRANCH, r1);
    expect([refused.leased ? 'leased' : refused.holder.runId, renewed.leased]).toEqual(['r1', true]);
    const leased = { type: 'workspace:leased', remote: world.remote, branch: BRANCH } as const;
    expect(capture.events).toEqual([leased, leased]);
    expectValidEvents(capture);
  });

  test(`${label}: a stale lease is taken over, and the event names the run it took from`, async () => {
    const { adapter, world, capture } = await start();
    await adapter.lease(world.remote, BRANCH, await world.run('r1', 'running', false));
    const taken = await adapter.lease(world.remote, BRANCH, await world.run('r2'));
    expect(parseIssues(LeaseResult, taken)).toEqual([]);
    expect({ leased: taken.leased, took: taken.leased ? taken.took : undefined }).toEqual({ leased: true, took: 'r1' });
    expect(capture.events.at(-1)).toEqual({
      type: 'workspace:leased',
      remote: world.remote,
      branch: BRANCH,
      took: 'r1',
    });
    expectValidEvents(capture);
  });

  test(`${label}: only the holder releases a lease, which frees the branch, and emits workspace:lease_released`, async () => {
    const { adapter, world, capture } = await start();
    await adapter.lease(world.remote, BRANCH, await world.run('r1'));
    const byOther = await adapter.releaseLease(world.remote, BRANCH, 'r2');
    const byHolder = await adapter.releaseLease(world.remote, BRANCH, 'r1');
    expect([byOther, byHolder].flatMap((result) => parseIssues(Released, result))).toEqual([]);
    expect([byOther.released, byHolder.released]).toEqual([false, true]);
    expect((await adapter.lease(world.remote, BRANCH, await world.run('r2'))).leased).toBe(true);
    expect(capture.events).toEqual([
      { type: 'workspace:leased', remote: world.remote, branch: BRANCH },
      { type: 'workspace:lease_released', remote: world.remote, branch: BRANCH },
      { type: 'workspace:leased', remote: world.remote, branch: BRANCH },
    ]);
    expectValidEvents(capture);
  });

  test(`${label}: a workspace is a detached checkout of the base, in the run directory, and emits workspace:created`, async () => {
    const { adapter, world, capture } = await start();
    const r1 = await world.run('r1');
    const workspace = await adapter.create(r1, { base: world.base, branch: BRANCH });
    expect(parseIssues(Workspace, workspace)).toEqual([]);
    const { path, branch, baseSha } = workspace;
    expect({ path, branch, baseSha }).toEqual({
      path: join(r1.runDir, 'workspace'),
      branch: BRANCH,
      baseSha: world.baseSha,
    });
    expect(world.git(path, 'rev-parse', 'HEAD')).toEqual({ code: 0, stdout: world.baseSha });
    expect(world.git(path, 'symbolic-ref', '-q', 'HEAD')).toEqual({ code: 1, stdout: '' });
    expect(timed(capture.events)).toEqual([
      { type: 'workspace:created', path, branch: BRANCH, baseSha: world.baseSha, durationMs: 'ms' },
    ]);
    expectValidEvents(capture);
  });

  test(`${label}: two runs hold workspaces for the same branch name, since neither checks it out`, async () => {
    const { adapter, world } = await start();
    const r1 = await world.run('r1');
    const r2 = await world.run('r2');
    const first = await adapter.create(r1, { base: world.base, branch: BRANCH });
    const second = await adapter.create(r2, { base: world.base, branch: BRANCH });
    expect([first.path, second.path].map((path) => [path, existsSync(path)])).toEqual([
      [join(r1.runDir, 'workspace'), true],
      [join(r2.runDir, 'workspace'), true],
    ]);
  });

  test(`${label}: diff gives the working tree's edits against the base`, async () => {
    const { adapter, world } = await start();
    const workspace = await adapter.create(await world.run('r1'), { base: world.base, branch: BRANCH });
    writeFileSync(join(workspace.path, world.tracked), 'an edit in the workspace\n', { flag: 'a' });
    const diff = await adapter.diff(workspace.path, workspace.baseSha);
    expect(parseIssues(Diff, diff)).toEqual([]);
    expect(diff.patch).toContain(`+++ b/${world.tracked}`);
    expect(diff.patch).toContain('+an edit in the workspace');
  });

  test(`${label}: diff's patch is whole, so it applies to a fresh checkout of the base`, async () => {
    const { adapter, world } = await start();
    const workspace = await adapter.create(await world.run('r1'), { base: world.base, branch: BRANCH });
    writeFileSync(join(workspace.path, world.tracked), 'an edit, then a blank line\n\n', { flag: 'a' });
    const { patch } = await adapter.diff(workspace.path, workspace.baseSha);
    const fresh = await adapter.create(await world.run('r2'), { base: world.base, branch: BRANCH });
    const file = join(world.runsDir, 'r2', 'edit.patch');
    writeFileSync(file, patch);
    expect(world.git(fresh.path, 'apply', '--check', file)).toEqual({ code: 0, stdout: '' });
  });

  test(`${label}: diff includes the files the run created, so its patch creates them, but not the ignored ones`, async () => {
    const { adapter, world } = await start();
    const workspace = await adapter.create(await world.run('r1'), { base: world.base, branch: BRANCH });
    mkdirSync(join(workspace.path, 'src', 'new dir'), { recursive: true });
    writeFileSync(join(workspace.path, 'src', 'new dir', 'created.ts'), 'export const created = true;\n');
    writeFileSync(join(workspace.path, '.gitignore'), '\n*.log\n', { flag: 'a' });
    writeFileSync(join(workspace.path, 'run.log'), 'noise\n');
    const { patch } = await adapter.diff(workspace.path, workspace.baseSha);
    expect(patch).toContain('+++ b/src/new dir/created.ts');
    expect(patch).not.toContain('run.log');
    const fresh = await adapter.create(await world.run('r2'), { base: world.base, branch: BRANCH });
    const file = join(world.runsDir, 'r2', 'created.patch');
    writeFileSync(file, patch);
    expect(world.git(fresh.path, 'apply', file)).toEqual({ code: 0, stdout: '' });
    expect(readFileSync(join(fresh.path, 'src', 'new dir', 'created.ts'), 'utf8')).toBe(
      'export const created = true;\n',
    );
  });

  test(`${label}: readTree copies the named paths as committed at the default branch's tip, ignores the working tree's edits, and returns the tip's sha`, async () => {
    const { adapter, world, capture } = await start();
    const into = mkdtempSync(join(tmpdir(), 'sail-read-tree-'));
    const file = join(world.repoDir, world.tracked);
    const committed = readFileSync(file, 'utf8');
    writeFileSync(file, 'an uncommitted edit\n');
    try {
      const read = await adapter.readTree(into, { paths: [world.tracked] });
      expect(read).toEqual({ sha: world.baseSha });
      expect(readFileSync(join(into, world.tracked), 'utf8')).toBe(committed);
      expect(capture.events).toEqual([]);
    } finally {
      writeFileSync(file, committed);
      rmSync(into, { recursive: true, force: true });
    }
  });

  test(`${label}: readTree skips a path the commit lacks and copies the others`, async () => {
    const { adapter, world } = await start();
    const into = mkdtempSync(join(tmpdir(), 'sail-read-tree-'));
    try {
      const read = await adapter.readTree(into, { paths: ['no-such-path', world.tracked] });
      expect([read.sha, existsSync(join(into, 'no-such-path')), existsSync(join(into, world.tracked))]).toEqual([
        world.baseSha,
        false,
        true,
      ]);
    } finally {
      rmSync(into, { recursive: true, force: true });
    }
  });

  test(`${label}: readTree reads at the base it is given, and refuses as invalid a base that names no commit`, async () => {
    const { adapter, world } = await start();
    const into = mkdtempSync(join(tmpdir(), 'sail-read-tree-'));
    try {
      const given = await adapter.readTree(into, { paths: [world.tracked], base: world.baseSha });
      const refused = await settle(adapter.readTree(into, { paths: [world.tracked], base: 'no-such-ref' }));
      expect({ given, refused }).toEqual({
        given: { sha: world.baseSha },
        refused: { rejected: { port: 'workspace', op: 'readTree', code: 'invalid' } },
      });
    } finally {
      rmSync(into, { recursive: true, force: true });
    }
  });

  test(`${label}: release removes a workspace unless it is kept, and emits workspace:released either way`, async () => {
    const { adapter, world, capture } = await start();
    const r1 = await world.run('r1');
    const r2 = await world.run('r2');
    const removed = await adapter.create(r1, { base: world.base, branch: BRANCH });
    const kept = await adapter.create(r2, { base: world.base, branch: BRANCH });
    const results = [await adapter.release(r1, false), await adapter.release(r2, true)];
    expect(results.flatMap((result) => parseIssues(WorkspaceReleased, result))).toEqual([]);
    expect(results.map(bare)).toEqual([
      { path: removed.path, kept: false },
      { path: kept.path, kept: true },
    ]);
    expect([existsSync(removed.path), existsSync(kept.path)]).toEqual([false, true]);
    // The removed worktree is gone from the repository's list too, not only from the disk.
    const listed = world.git(kept.path, 'worktree', 'list', '--porcelain').stdout.split('\n');
    expect([listed.includes(`worktree ${removed.path}`), listed.includes(`worktree ${kept.path}`)]).toEqual([
      false,
      true,
    ]);
    expect(capture.events.filter((event) => event.type === 'workspace:released')).toEqual([
      { type: 'workspace:released', path: removed.path, kept: false },
      { type: 'workspace:released', path: kept.path, kept: true },
    ]);
    expectValidEvents(capture);
  });

  test(`${label}: a released workspace whose HEAD is past the base run.json records keeps it at refs/sail/runs/<runId>, out of git branch, and says so on workspace:released`, async () => {
    const { adapter, world, capture } = await start();
    const ids = ['moved', 'unmoved', 'unrecorded', 'kept'];
    const runs: RunRef[] = [];
    const paths: string[] = [];
    for (const id of ids) {
      const run = await world.run(id);
      runs.push(run);
      paths.push((await adapter.create(run, { base: world.base, branch: BRANCH })).path);
    }
    const [moved = '', unmoved = '', unrecorded = '', kept = ''] = paths;
    // Only run.json's `repository.baseSha` is read. `unrecorded` has none, as a start refused before run.json has.
    const header = { repository: { url: world.remote, defaultBranch: world.defaultBranch, baseSha: world.baseSha } };
    for (const id of ['moved', 'unmoved', 'kept']) {
      writeFileSync(join(world.runsDir, id, 'run.json'), JSON.stringify(header));
    }
    for (const path of [moved, unrecorded, kept]) {
      expect(world.git(path, 'commit', '-q', '--allow-empty', '-m', 'work').code).toBe(0);
    }
    const head = world.git(moved, 'rev-parse', 'HEAD').stdout;
    const results = [];
    for (const [index, run] of runs.entries()) results.push(await adapter.release(run, ids[index] === 'kept'));
    expect(results.flatMap((result) => parseIssues(WorkspaceReleased, result))).toEqual([]);
    expect(results.map(bare)).toEqual([
      { path: moved, kept: false, ref: 'refs/sail/runs/moved', head },
      { path: unmoved, kept: false },
      { path: unrecorded, kept: false },
      { path: kept, kept: true },
    ]);
    // A failed run whose workspace a sweep takes keeps its commits the same way.
    const swept = await adapter.create(await world.run('swept', 'failed'), { base: world.base, branch: BRANCH });
    writeFileSync(join(world.runsDir, 'swept', 'run.json'), JSON.stringify(header));
    world.git(swept.path, 'commit', '-q', '--allow-empty', '-m', 'swept work');
    const sweptHead = world.git(swept.path, 'rev-parse', 'HEAD').stdout;
    expect((await adapter.sweep(world.runsDir)).paths).toEqual([swept.path]);
    expect({
      refs: world.git(kept, 'for-each-ref', '--format=%(refname) %(objectname)', 'refs/sail/').stdout.split('\n'),
      // No branch reaches it. `git branch` would list a detached HEAD that contains it as (no branch).
      branches: world.git(kept, 'for-each-ref', '--contains', head, 'refs/heads', 'refs/remotes').stdout,
      log: world.git(kept, 'log', '-1', '--format=%s', 'refs/sail/runs/moved').stdout,
    }).toEqual({
      refs: [`refs/sail/runs/moved ${head}`, `refs/sail/runs/swept ${sweptHead}`],
      branches: '',
      log: 'work',
    });
    expect(capture.events.filter((event) => event.type === 'workspace:released')[0]).toEqual({
      type: 'workspace:released',
      path: moved,
      kept: false,
      ref: 'refs/sail/runs/moved',
      head,
    });
    expectValidEvents(capture);
  });

  test(`${label}: a released workspace whose HEAD a remote-tracking ref reaches keeps it at refs/sail/runs/<runId> all the same, and so does a swept one`, async () => {
    const { adapter, world, capture } = await start();
    const pushedRun = await world.run('pushed');
    const pushed = (await adapter.create(pushedRun, { base: world.base, branch: BRANCH })).path;
    const swept = (
      await adapter.create(await world.run('swept-pushed', 'failed'), { base: world.base, branch: BRANCH })
    ).path;
    const header = { repository: { url: world.remote, defaultBranch: world.defaultBranch, baseSha: world.baseSha } };
    const heads: string[] = [];
    for (const [id, path] of [
      ['pushed', pushed],
      ['swept-pushed', swept],
    ] as const) {
      writeFileSync(join(world.runsDir, id, 'run.json'), JSON.stringify(header));
      expect(world.git(path, 'commit', '-q', '--allow-empty', '-m', `${id} work`).code).toBe(0);
      const head = world.git(path, 'rev-parse', 'HEAD').stdout;
      heads.push(head);
      // The state a push leaves: a remote-tracking ref reaching the head.
      expect(world.git(path, 'update-ref', `refs/remotes/origin/sail/${id}`, head).code).toBe(0);
    }
    const [head = '', sweptHead = ''] = heads;
    const released = await adapter.release(pushedRun, false);
    expect(parseIssues(WorkspaceReleased, released)).toEqual([]);
    expect(bare(released)).toEqual({ path: pushed, kept: false, ref: 'refs/sail/runs/pushed', head });
    expect((await adapter.sweep(world.runsDir)).paths).toEqual([swept]);
    expect(
      world
        .git(
          world.repoDir,
          'for-each-ref',
          '--format=%(refname) %(objectname)',
          'refs/sail/runs/pushed',
          'refs/sail/runs/swept-pushed',
        )
        .stdout.split('\n'),
    ).toEqual([`refs/sail/runs/pushed ${head}`, `refs/sail/runs/swept-pushed ${sweptHead}`]);
    expect(capture.events.filter((event) => event.type === 'workspace:released')[0]).toEqual({
      type: 'workspace:released',
      path: pushed,
      kept: false,
      ref: 'refs/sail/runs/pushed',
      head,
    });
    expectValidEvents(capture);
  });

  test(`${label}: sweep removes the workspaces of completed and failed runs, and keeps the rest`, async () => {
    const { adapter, world } = await start();
    const statuses: (Status | 'none')[] = ['completed', 'failed', 'running', 'suspended', 'none'];
    const paths: string[] = [];
    for (const status of statuses) {
      const run = await world.run(`r-${status}`, status);
      paths.push((await adapter.create(run, { base: world.base, branch: BRANCH })).path);
    }
    const swept = await adapter.sweep(world.runsDir);
    expect(parseIssues(Swept, swept)).toEqual([]);
    expect(swept.paths).toEqual(paths.slice(0, 2).sort());
    expect(swept.failed).toEqual([]);
    expect(paths.map((path) => existsSync(path))).toEqual([false, false, true, true, true]);
  });

  test.skipIf(process.getuid?.() === 0)(
    `${label}: a workspace a sweep can't remove is left in failed with why, and every other ended run's is still removed`,
    async () => {
      const { adapter, world } = await start();
      const r1 = await world.run('r1', 'completed');
      const r2 = await world.run('r2', 'completed');
      const r3 = await world.run('r3', 'completed');
      const paths: string[] = [];
      for (const run of [r1, r2, r3]) {
        paths.push((await adapter.create(run, { base: world.base, branch: BRANCH })).path);
      }
      chmodSync(r2.runDir, 0o555);
      try {
        const swept = await settle(adapter.sweep(world.runsDir));
        expect('rejected' in swept).toBe(false);
        if ('rejected' in swept) return;
        expect(parseIssues(Swept, swept)).toEqual([]);
        expect(swept.paths).toEqual([join(r1.runDir, 'workspace'), join(r3.runDir, 'workspace')]);
        expect(swept.failed).toHaveLength(1);
        expect(swept.failed[0]?.path).toBe(paths[1]);
        expect(typeof swept.failed[0]?.reason).toBe('string');
        expect(swept.failed[0]?.reason.length).toBeGreaterThan(0);
        expect(paths.map((path) => existsSync(path))).toEqual([false, true, false]);
      } finally {
        chmodSync(r2.runDir, 0o755);
      }
    },
  );

  test(`${label}: repository() names the remote that keys the leases, and the default branch`, async () => {
    const { adapter, world } = await start();
    const repository = await settle(adapter.repository());
    expect(parseIssues(Repository, repository)).toEqual([]);
    expect('rejected' in repository ? repository : bare(repository)).toEqual({
      url: world.remote,
      defaultBranch: world.defaultBranch,
    });
  });

  test(`${label}: a workspace created with no base starts from the default branch's tip`, async () => {
    const { adapter, world } = await start();
    const r1 = await world.run('r1');
    const workspace = held(await settle(adapter.create(r1, { branch: BRANCH })));
    expect(workspace).toEqual({ path: join(r1.runDir, 'workspace'), branch: BRANCH, baseSha: world.baseSha });
    const path = 'path' in workspace ? workspace.path : r1.runDir;
    expect(world.git(path, 'rev-parse', 'HEAD')).toEqual({ code: 0, stdout: world.baseSha });
  });

  test(`${label}: a workspace for a branch the remote has starts from its tip, and workspace:created records it as baseSha`, async () => {
    const { adapter, world, capture } = await start();
    const branch = 'sail/FAKE-77-published';
    const tip = world.publishBranch(branch);
    const r1 = await world.run('r1');
    const workspace = held(await settle(adapter.create(r1, { branch })));
    const path = 'path' in workspace ? workspace.path : r1.runDir;
    expect({
      workspace,
      head: world.git(path, 'rev-parse', 'HEAD').stdout,
      created: timed(capture.events).filter((event) => event.type === 'workspace:created'),
    }).toEqual({
      workspace: { path: join(r1.runDir, 'workspace'), branch, baseSha: tip },
      head: tip,
      created: [
        { type: 'workspace:created', path: join(r1.runDir, 'workspace'), branch, baseSha: tip, durationMs: 'ms' },
      ],
    });
    expect(tip).not.toBe(world.baseSha);
  });

  test(`${label}: an explicit base wins over the branch's tip`, async () => {
    const { adapter, world } = await start();
    const branch = 'sail/FAKE-78-published';
    world.publishBranch(branch);
    const workspace = held(await settle(adapter.create(await world.run('r1'), { base: world.base, branch })));
    expect('baseSha' in workspace ? workspace.baseSha : workspace).toBe(world.baseSha);
  });

  /** Commits `n` empty commits one after another on `world.baseSha`, in the repository itself, and returns their shas. */
  const commitsPastBase = (world: WorkspaceWorld, n: number): string[] => {
    const tree = world.git(world.repoDir, 'rev-parse', `${world.baseSha}^{tree}`).stdout;
    const shas: string[] = [];
    let parent = world.baseSha;
    for (let index = 1; index <= n; index++) {
      parent = world.git(world.repoDir, 'commit-tree', tree, '-p', parent, '-m', `task ${index}`).stdout;
      shas.push(parent);
    }
    return shas;
  };

  test(`${label}: create with carry starts from the carried run's run ref and keeps the base as baseSha`, async () => {
    const { adapter, world, capture } = await start();
    const [, tip = ''] = commitsPastBase(world, 2);
    expect(world.git(world.repoDir, 'update-ref', 'refs/sail/runs/source', tip).code).toBe(0);
    const source = await world.run('source', 'failed');
    const r1 = await world.run('r1');
    const workspace = await adapter.create(r1, { base: world.base, branch: BRANCH, carry: source });
    expect(parseIssues(Workspace, workspace)).toEqual([]);
    expect({
      workspace: { baseSha: workspace.baseSha, startSha: workspace.startSha },
      head: world.git(workspace.path, 'rev-parse', 'HEAD').stdout,
      log: world.git(workspace.path, 'log', '--format=%s', `${world.baseSha}..HEAD`).stdout,
      created: timed(capture.events).filter((event) => event.type === 'workspace:created'),
    }).toEqual({
      workspace: { baseSha: world.baseSha, startSha: tip },
      head: tip,
      log: 'task 2\ntask 1',
      created: [
        {
          type: 'workspace:created',
          path: workspace.path,
          branch: BRANCH,
          baseSha: world.baseSha,
          startSha: tip,
          durationMs: 'ms',
        },
      ],
    });
    expectValidEvents(capture);
  });

  test(`${label}: create with carry starts from the carried run's live workspace's HEAD`, async () => {
    const { adapter, world } = await start();
    const source = await world.run('source');
    const made = await adapter.create(source, { base: world.base, branch: BRANCH });
    expect(world.git(made.path, 'commit', '-q', '--allow-empty', '-m', 'in the workspace').code).toBe(0);
    const head = world.git(made.path, 'rev-parse', 'HEAD').stdout;
    // A run ref older than the workspace's HEAD loses to it.
    const [older = ''] = commitsPastBase(world, 1);
    world.git(world.repoDir, 'update-ref', 'refs/sail/runs/source', older);
    const workspace = await adapter.create(await world.run('r1'), { base: world.base, branch: BRANCH, carry: source });
    expect({
      baseSha: workspace.baseSha,
      startSha: workspace.startSha,
      head: world.git(workspace.path, 'rev-parse', 'HEAD').stdout,
    }).toEqual({ baseSha: world.baseSha, startSha: head, head });
  });

  test(`${label}: create with carry starts at the base when the carried run has nothing past it`, async () => {
    const { adapter, world, capture } = await start();
    const none = await world.run('none', 'failed');
    const atBase = await world.run('at-base');
    await adapter.create(atBase, { base: world.base, branch: BRANCH });
    const results = [];
    for (const [id, carry] of [
      ['r1', none],
      ['r2', atBase],
    ] as const) {
      const workspace = await adapter.create(await world.run(id), { base: world.base, branch: BRANCH, carry });
      results.push({
        startSha: workspace.startSha,
        head: world.git(workspace.path, 'rev-parse', 'HEAD').stdout,
      });
    }
    expect(results).toEqual([
      { startSha: undefined, head: world.baseSha },
      { startSha: undefined, head: world.baseSha },
    ]);
    expect(
      capture.events.filter((event) => event.type === 'workspace:created').map((event) => 'startSha' in event),
    ).toEqual([false, false, false]);
  });

  test(`${label}: commits lists what the run's workspace holds past the base, oldest first, with each committer time`, async () => {
    const { adapter, world } = await start();
    const run = await world.run('r1');
    const made = await adapter.create(run, { base: world.base, branch: BRANCH });
    for (const subject of ['first', 'second']) {
      expect(world.git(made.path, 'commit', '-q', '--allow-empty', '-m', subject).code).toBe(0);
    }
    const shas = world.git(made.path, 'log', '--reverse', '--format=%H', `${world.baseSha}..HEAD`).stdout.split('\n');
    const listed = (await adapter.commits?.(run, { baseSha: world.baseSha })) ?? [];
    expect(listed.map((commit) => commit.sha)).toEqual(shas);
    expect(listed).toHaveLength(2);
    for (const commit of listed) expect(new Date(commit.committedAt).toISOString().slice(0, 4)).toMatch(/^20/);
    const times = world.git(made.path, 'log', '--reverse', '--format=%cI', `${world.baseSha}..HEAD`).stdout.split('\n');
    expect(listed.map((commit) => commit.committedAt)).toEqual(times);
  });

  test(`${label}: commits lists none for a run with no commit, and the ref's commits for a released run`, async () => {
    const { adapter, world } = await start();
    const clean = await world.run('clean');
    await adapter.create(clean, { base: world.base, branch: BRANCH });
    expect(await adapter.commits?.(clean, { baseSha: world.baseSha })).toEqual([]);
    const released = await world.run('released');
    const made = await adapter.create(released, { base: world.base, branch: BRANCH });
    const header = { repository: { url: world.remote, defaultBranch: world.defaultBranch, baseSha: world.baseSha } };
    writeFileSync(join(world.runsDir, 'released', 'run.json'), JSON.stringify(header));
    world.git(made.path, 'commit', '-q', '--allow-empty', '-m', 'kept');
    const head = world.git(made.path, 'rev-parse', 'HEAD').stdout;
    await adapter.release(released, false);
    const listed = await adapter.commits?.(released, { baseSha: world.baseSha });
    expect(listed?.map((commit) => commit.sha)).toEqual([head]);
  });

  test(`${label}: commits lists none for a run with neither a workspace nor a run ref`, async () => {
    const { adapter, world } = await start();
    expect(await adapter.commits?.(await world.run('nothing'), { baseSha: world.baseSha })).toEqual([]);
  });

  test(`${label}: create with carry refuses as invalid a run ref that does not descend from the base`, async () => {
    const { adapter, world } = await start();
    const tree = world.git(world.repoDir, 'rev-parse', `${world.baseSha}^{tree}`).stdout;
    const orphan = world.git(world.repoDir, 'commit-tree', tree, '-m', 'unrelated').stdout;
    world.git(world.repoDir, 'update-ref', 'refs/sail/runs/source', orphan);
    const source = await world.run('source', 'failed');
    const r1 = await world.run('r1');
    const rejected = await settle(adapter.create(r1, { base: world.base, branch: BRANCH, carry: source }));
    expect(rejected).toEqual({ rejected: { port: 'workspace', op: 'create', code: 'invalid' } });
    expect(existsSync(join(r1.runDir, 'workspace'))).toBe(false);
  });

  test(`${label}: a fallback is where a branch the remote lacks starts, and the branch's tip wins over it (review V2)`, async () => {
    const { adapter, world } = await start();
    const fallback = world.publishBranch('sail/FAKE-79-elsewhere');
    const tip = world.publishBranch('sail/FAKE-80-published');
    const absent = held(await settle(adapter.create(await world.run('r1'), { branch: 'sail/FAKE-81', fallback })));
    const present = held(
      await settle(adapter.create(await world.run('r2'), { branch: 'sail/FAKE-80-published', fallback })),
    );
    const sha = (workspace: ReturnType<typeof held>) => ('baseSha' in workspace ? workspace.baseSha : workspace);
    expect([sha(absent), sha(present)]).toEqual([fallback, tip]);
  });

  test(`${label}: diff over <rev>...HEAD is taken against the merge-base, and diff over a sha against that sha`, async () => {
    const { adapter, world } = await start();
    const { path } = await adapter.create(await world.run('r1'), { base: world.base, branch: BRANCH });
    const commit = (file: string) => {
      writeFileSync(join(path, file), `${file}\n`);
      world.git(path, 'add', file);
      world.git(path, 'commit', '-q', '-m', file);
      return world.git(path, 'rev-parse', 'HEAD').stdout;
    };
    // Two lines of work from the base: `aside` on one, then `ahead` and an uncommitted edit on the other, checked out.
    const aside = commit('aside.txt');
    world.git(path, 'checkout', '-q', '--detach', world.baseSha);
    const ahead = commit('ahead.txt');
    writeFileSync(join(path, world.tracked), 'an uncommitted edit\n', { flag: 'a' });
    const files = (patch: string) => [...patch.matchAll(/^\+\+\+ b\/(.+)$/gm)].map((match) => match[1]).sort();
    const patchOf = async (range: string) => {
      const diff = await settle(adapter.diff(path, range));
      return 'rejected' in diff ? diff : files(diff.patch);
    };
    expect({
      threeDots: await patchOf(`${aside}...HEAD`),
      openEnded: await patchOf(`${aside}...`),
      sha: await patchOf(ahead),
    }).toEqual({
      threeDots: ['ahead.txt', world.tracked].sort(),
      openEnded: ['ahead.txt', world.tracked].sort(),
      sha: [world.tracked],
    });
  });

  test(`${label}: diff refuses as invalid a range outside <rev>, <rev>... and <rev>...HEAD, and a rev that names nothing`, async () => {
    const { adapter, world } = await start();
    const { path } = await adapter.create(await world.run('r1'), { base: world.base, branch: BRANCH });
    /** How `diff()` refused `range`, and whether it said the range itself is none: `'diffed'` when it didn't refuse. */
    const refusal = async (range: string) => {
      try {
        await adapter.diff(path, range);
        return 'diffed';
      } catch (error) {
        const said = messageOf(error).includes('is not a range') ? 'not a range' : 'a range';
        return { rejected: portFailure(error), range: said };
      }
    };
    const invalid = { port: 'workspace', op: 'diff', code: 'invalid' };
    expect({
      twoDots: await refusal(`${world.base}..HEAD`),
      otherRight: await refusal(`${world.base}...${world.base}`),
      option: await refusal('--output=/dev/null'),
      optionOnTheLeft: await refusal('-p...HEAD'),
      nothing: await refusal('no-such-rev...HEAD'),
    }).toEqual({
      twoDots: { rejected: invalid, range: 'not a range' },
      otherRight: { rejected: invalid, range: 'not a range' },
      option: { rejected: invalid, range: 'not a range' },
      optionOnTheLeft: { rejected: invalid, range: 'not a range' },
      nothing: { rejected: invalid, range: 'a range' },
    });
  });

  test(`${label}: reopen gives back the run's workspace while its HEAD descends from its base, and emits nothing`, async () => {
    const { adapter, world, capture } = await start();
    const r1 = await world.run('r1');
    const created = await adapter.create(r1, { base: world.base, branch: BRANCH });
    writeFileSync(join(created.path, 'work.txt'), 'work\n');
    world.git(created.path, 'add', 'work.txt');
    world.git(created.path, 'commit', '-q', '-m', 'work');
    const before = capture.events.length;
    const reopened = await settle(adapter.reopen(r1, { branch: BRANCH, baseSha: world.baseSha }));
    expect(parseIssues(Workspace, reopened)).toEqual([]);
    expect(held(reopened)).toEqual({ path: created.path, branch: BRANCH, baseSha: world.baseSha });
    expect(capture.events.length).toBe(before);
  });

  test(`${label}: reopen refuses as invalid a workspace that is gone, is no worktree, or has lost its base`, async () => {
    const { adapter, world } = await start();
    const reopened = async (spoil: (path: string) => void) => {
      const run = await world.run(`r-${Math.random().toString(36).slice(2, 8)}`);
      const { path } = await adapter.create(run, { base: world.base, branch: BRANCH });
      spoil(path);
      return settle(adapter.reopen(run, { branch: BRANCH, baseSha: world.baseSha }));
    };
    const invalid = { rejected: { port: 'workspace', op: 'reopen', code: 'invalid' } };
    expect({
      gone: await reopened((path) => rmSync(path, { recursive: true, force: true })),
      notAWorktree: await reopened((path) => rmSync(join(path, '.git'), { force: true })),
      baseLost: await reopened((path) => {
        const orphan = world.git(path, 'commit-tree', 'HEAD^{tree}', '-m', 'orphan').stdout;
        world.git(path, 'checkout', '-q', '--detach', orphan);
      }),
    }).toEqual({ gone: invalid, notAWorktree: invalid, baseLost: invalid });
  });

  test(`${label}: a renewal is refused while its run is alive in another process, and taken once that process is gone`, async () => {
    const { adapter, world } = await start();
    const r1 = await world.run('r1');
    const other = liveProcess();
    try {
      await adapter.lease(world.remote, BRANCH, { ...r1, pid: other.pid });
      const whileAlive = await adapter.lease(world.remote, BRANCH, r1);
      other.stop();
      await Bun.sleep(50);
      const once = await adapter.lease(world.remote, BRANCH, r1);
      expect({
        whileAlive: whileAlive.leased ? 'renewed' : { runId: whileAlive.holder.runId, pid: whileAlive.holder.pid },
        once: once.leased ? once.lease.pid : 'refused',
      }).toEqual({ whileAlive: { runId: 'r1', pid: other.pid }, once: r1.pid });
    } finally {
      other.stop();
    }
  });

  test(`${label}: holder names a live or suspended run's lease, nothing for a free branch or an ended run, and takes nothing`, async () => {
    const { adapter, world, capture } = await start();
    const branch = (n: number) => `sail/FAKE-${n}`;
    const live = await world.run('r1');
    const suspended = await world.run('r2', 'suspended', false);
    await adapter.lease(world.remote, branch(1), live);
    await adapter.lease(world.remote, branch(2), suspended);
    await adapter.lease(world.remote, branch(3), await world.run('r3', 'completed'));
    await adapter.lease(world.remote, branch(4), await world.run('r4', 'running', false));
    const leasedEvents = capture.events.length;
    const runIds = [];
    for (const n of [1, 2, 3, 4, 5]) runIds.push((await adapter.holder(world.remote, branch(n)))?.runId);
    expect(runIds).toEqual(['r1', 'r2', undefined, undefined, undefined]);
    expect(await adapter.holder(world.remote, branch(1))).toMatchObject({
      remote: world.remote,
      branch: branch(1),
      pid: live.pid,
    });
    expect(capture.events).toHaveLength(leasedEvents);
    const taken = await adapter.lease(world.remote, branch(4), await world.run('r5'));
    expect(taken.leased ? taken.took : 'refused').toBe('r4');
  });

  test(`${label}: capabilities parse`, async () => {
    const { adapter } = await start();
    expect(parseIssues(WorkspaceCapabilities, adapter.capabilities())).toEqual([]);
  });
  if (makeStanding !== undefined) standingCases(label, makeStanding);
}

/** The cases of an adapter whose `standing` option is on. */
function standingCases(label: string, make: MakeWorkspace): void {
  const start = async () => {
    const capture = captureEvents();
    return { capture, ...(await make(capture.emit)) };
  };
  /** The run as a start passes it: its workflow, with room for two standing workspaces unless `cap` says otherwise. */
  const asStart = <R extends RunRef>(run: R, cap: number | null = 2): RunRef => ({
    runId: run.runId,
    runDir: run.runDir,
    workflow: 'demo',
    ...(cap === null ? {} : { maxConcurrentRuns: cap }),
  });
  /** What a started run's header records: its base and where its workspace is, relative to the run directory. */
  const writeHeader = (world: WorkspaceWorld, run: RunRef, workspace: string) =>
    writeFileSync(join(run.runDir, 'run.json'), JSON.stringify({ workspace, repository: { baseSha: world.baseSha } }));
  const ignoreCache = (world: WorkspaceWorld) => {
    const exclude = join(world.repoDir, '.git', 'info', 'exclude');
    mkdirSync(join(world.repoDir, '.git', 'info'), { recursive: true });
    writeFileSync(exclude, 'cache/\n');
  };
  const created = (capture: Captured<ProviderEvent>) =>
    capture.events.filter((event) => event.type === 'workspace:created');

  test(`${label}: standing: two consecutive runs of a workflow get one path, the ignored file stays, the tracked edit and the untracked file do not`, async () => {
    const { adapter, world, capture } = await start();
    ignoreCache(world);
    const first = asStart(await world.run('r1'));
    const one = await adapter.create(first, { base: world.base, branch: BRANCH });
    expect(one.path).toBe(join(world.runsDir, 'standing', 'demo-0', 'workspace'));
    writeHeader(world, first, '../standing/demo-0/workspace');
    mkdirSync(join(one.path, 'cache'));
    writeFileSync(join(one.path, 'cache', 'warm'), 'warm');
    writeFileSync(join(one.path, world.tracked), 'edited\n');
    writeFileSync(join(one.path, 'left.txt'), 'left');
    await adapter.release(first, false);

    const two = await adapter.create(asStart(await world.run('r2')), { base: world.base, branch: BRANCH });
    expect(two.path).toBe(one.path);
    expect(readFileSync(join(two.path, 'cache', 'warm'), 'utf8')).toBe('warm');
    expect(readFileSync(join(two.path, world.tracked), 'utf8')).toBe(
      world.git(world.repoDir, 'show', `${world.baseSha}:${world.tracked}`).stdout + '\n',
    );
    expect(existsSync(join(two.path, 'left.txt'))).toBe(false);
    expect(created(capture).map((event) => (event as { standing?: string }).standing)).toEqual(['leased', 'leased']);
    expectValidEvents(capture);
  });

  test(`${label}: standing: two creates started at once for a cap of 2 get two paths, and a third run gets its own workspace saying none_free`, async () => {
    const { adapter, world, capture } = await start();
    const [r1, r2, r3] = [await world.run('r1'), await world.run('r2'), await world.run('r3')];
    const [a, b] = await Promise.all([
      adapter.create(asStart(r1), { base: world.base, branch: BRANCH }),
      adapter.create(asStart(r2), { base: world.base, branch: BRANCH }),
    ]);
    expect([a.path, b.path].sort()).toEqual([
      join(world.runsDir, 'standing', 'demo-0', 'workspace'),
      join(world.runsDir, 'standing', 'demo-1', 'workspace'),
    ]);
    const third = await adapter.create(asStart(r3), { base: world.base, branch: BRANCH });
    expect(third.path).toBe(join(r3.runDir, 'workspace'));
    expect(created(capture).map((event) => (event as { standing?: string }).standing)).toEqual([
      'leased',
      'leased',
      'none_free',
    ]);
    expectValidEvents(capture);
  });

  test(`${label}: standing: a workflow that declares no cap has one standing workspace`, async () => {
    const { adapter, world } = await start();
    const first = await adapter.create(asStart(await world.run('r1'), null), { base: world.base, branch: BRANCH });
    const r2 = await world.run('r2');
    const second = await adapter.create(asStart(r2, null), { base: world.base, branch: BRANCH });
    expect(first.path).toBe(join(world.runsDir, 'standing', 'demo-0', 'workspace'));
    expect(second.path).toBe(join(r2.runDir, 'workspace'));
  });

  test(`${label}: standing: release leaves the directory, says kept, keeps a head past the base at its run ref, and the next create takes the same path`, async () => {
    const { adapter, world, capture } = await start();
    const r1 = asStart(await world.run('r1'));
    const one = await adapter.create(r1, { base: world.base, branch: BRANCH });
    writeHeader(world, r1, '../standing/demo-0/workspace');
    writeFileSync(join(one.path, 'work.txt'), 'work\n');
    world.git(one.path, 'add', 'work.txt');
    world.git(one.path, 'commit', '-q', '-m', 'work');
    const head = world.git(one.path, 'rev-parse', 'HEAD').stdout;

    const released = await adapter.release(r1, false);
    expect(parseIssues(WorkspaceReleased, released)).toEqual([]);
    expect(bare(released)).toEqual({ path: one.path, kept: true, ref: 'refs/sail/runs/r1', head });
    expect(existsSync(one.path)).toBe(true);
    expect(world.git(world.repoDir, 'rev-parse', 'refs/sail/runs/r1').stdout).toBe(head);
    expect(capture.events.filter((event) => event.type === 'workspace:released')).toEqual([
      { type: 'workspace:released', path: one.path, kept: true, ref: 'refs/sail/runs/r1', head },
    ]);
    expectValidEvents(capture);

    const next = await adapter.create(asStart(await world.run('r2')), { base: world.base, branch: BRANCH });
    expect(next.path).toBe(one.path);
  });

  test(`${label}: standing: reopen finds the run's standing workspace through its header, with its uncommitted file and its commit, and is invalid when another run holds it`, async () => {
    const { adapter, world, capture } = await start();
    const r1 = asStart(await world.run('r1', 'suspended'));
    const one = await adapter.create(r1, { base: world.base, branch: BRANCH });
    writeHeader(world, r1, '../standing/demo-0/workspace');
    writeFileSync(join(one.path, 'work.txt'), 'work\n');
    world.git(one.path, 'add', 'work.txt');
    world.git(one.path, 'commit', '-q', '-m', 'work');
    writeFileSync(join(one.path, 'wip.txt'), 'wip');
    const before = capture.events.length;

    // A resume passes only the run directory and the run's id: the header says where the workspace is.
    const reopened = await settle(
      adapter.reopen({ runId: 'r1', runDir: r1.runDir }, { branch: BRANCH, baseSha: world.baseSha }),
    );
    expect(parseIssues(Workspace, reopened)).toEqual([]);
    expect(held(reopened)).toEqual({ path: one.path, branch: BRANCH, baseSha: world.baseSha });
    expect(existsSync(join(one.path, 'wip.txt'))).toBe(true);
    expect(existsSync(join(one.path, 'work.txt'))).toBe(true);
    expect(capture.events.length).toBe(before);

    const r2 = await world.run('r2');
    writeHeader(world, r2, '../standing/demo-0/workspace');
    const refused = await adapter.reopen(r2, { branch: BRANCH, baseSha: world.baseSha }).catch((error) => error);
    expect(portFailure(refused)).toEqual({ port: 'workspace', op: 'reopen', code: 'invalid' });
    expect(messageOf(refused)).toContain('held by run r1');
  });

  test(`${label}: standing: create with carry naming a run that released its standing workspace starts from its run ref`, async () => {
    const { adapter, world, capture } = await start();
    const r1 = asStart(await world.run('r1'));
    const one = await adapter.create(r1, { base: world.base, branch: BRANCH });
    writeHeader(world, r1, '../standing/demo-0/workspace');
    writeFileSync(join(one.path, 'work.txt'), 'work\n');
    world.git(one.path, 'add', 'work.txt');
    world.git(one.path, 'commit', '-q', '-m', 'work');
    const head = world.git(one.path, 'rev-parse', 'HEAD').stdout;
    await adapter.release(r1, false);

    const two = await adapter.create(asStart(await world.run('r2')), {
      base: world.base,
      branch: BRANCH,
      carry: { runId: 'r1', runDir: r1.runDir },
    });
    expect(two.startSha).toBe(head);
    expect(world.git(two.path, 'rev-parse', 'HEAD').stdout).toBe(head);
    expect(readFileSync(join(two.path, 'work.txt'), 'utf8')).toBe('work\n');
    expect(created(capture).at(-1)).toMatchObject({ startSha: head, standing: 'leased' });
  });

  test(`${label}: standing: sweep removes the per-run workspace of an ended run and leaves a standing workspace of another, listing no path for it`, async () => {
    const { adapter, world } = await start();
    const standingRun = asStart(await world.run('r1', 'completed'));
    const standing = await adapter.create(standingRun, { base: world.base, branch: BRANCH });
    writeHeader(world, standingRun, '../standing/demo-0/workspace');
    const own = await world.run('r2', 'completed');
    const perRun = await adapter.create({ runId: own.runId, runDir: own.runDir }, { base: world.base, branch: BRANCH });

    const swept = await adapter.sweep(world.runsDir);
    expect(swept.paths).toEqual([perRun.path]);
    expect(swept.failed).toEqual([]);
    expect(existsSync(standing.path)).toBe(true);
    expect(existsSync(perRun.path)).toBe(false);
  });

  test(`${label}: a run that names no workflow gets its own workspace, and the event has no standing field`, async () => {
    const { adapter, world, capture } = await start();
    const r1 = await world.run('r1');
    const made = await adapter.create({ runId: r1.runId, runDir: r1.runDir }, { base: world.base, branch: BRANCH });
    expect(made.path).toBe(join(r1.runDir, 'workspace'));
    expect(created(capture)[0]).not.toHaveProperty('standing');
  });
}
