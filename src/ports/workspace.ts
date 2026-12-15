// The Workspace port: gives a run its workspace and takes it away again, and keeps runs apart with machine-wide branch
// leases (ADR-0018). The port is the Workspace port, and a Workspace is the checkout it returns. `holder()` lets the
// watcher see a leased branch without taking it.
import type {
  Diff,
  Lease,
  LeaseHolder,
  LeaseResult,
  Released,
  Repository,
  Swept,
  Workspace,
  WorkspaceCapabilities,
  WorkspaceReleased,
} from './types';

/** The run a workspace belongs to. */
export interface RunRef {
  readonly runId: string;
  readonly runDir: string;
  /** The workflow the run belongs to. A start passes it, so an adapter that keeps standing workspaces can pick one. */
  readonly workflow?: string;
  /** The workflow's `maxConcurrentRuns`, when it declares one: how many standing workspaces it has. One when left out. */
  readonly maxConcurrentRuns?: number;
  /**
   * The run's workspace relative to its run directory, for a run whose header is not written yet. Left out, an adapter
   * reads it from the header's `workspace`, else it is `workspace`.
   */
  readonly workspace?: string;
}

export interface WorkspacePort {
  readonly name: string;
  /** The repository's remote, which keys its leases, and the default branch a run starts from. */
  repository(): Promise<Repository>;
  /** Emits `workspace:leased` when leased, with `took` when a stale lease was taken over.
   * A `suspended` holder marks only its own lease and emits nothing. A refusal may name its `file`.
   */
  lease(remote: string, branch: string, holder: LeaseHolder): Promise<LeaseResult>;
  /** Emits `workspace:lease_released` when released. */
  releaseLease(remote: string, branch: string, runId: string): Promise<Released>;
  /**
   * The lease of the run that holds `branch` of `remote` now, or undefined when it is free or its lease is stale. A read:
   * it takes nothing, removes nothing and emits nothing.
   */
  holder(remote: string, branch: string): Promise<Lease | undefined>;
  /**
   * A detached checkout of `base`, recording `branch` for the later push. Left out, `base` is `branch`'s tip on the remote
   * when the remote has it, else `fallback`, else the default branch's tip. `signal` stops whatever the adapter fetches
   * first. Emits `workspace:created`.
   *
   * `carry` is the run whose commits the checkout starts from: its workspace's `HEAD` while that workspace exists, else
   * its run ref. It applies only when that commit differs from the base and descends from it; one that does not descend
   * is `invalid`. `baseSha` stays the base, and `startSha` (on the workspace and on `workspace:created`) names the
   * commit checked out, only when it was carried.
   *
   * An adapter with standing workspaces may give a run one it keeps between runs (`run.workflow` names the workflow, and
   * `run.maxConcurrentRuns` how many there are), its commit checked out in place, and a per-run workspace when none is
   * free. A standing workspace is never removed: `release` frees it and reports `kept: true`.
   */
  create(
    run: RunRef,
    from: {
      readonly branch: string;
      readonly base?: string;
      readonly fallback?: string;
      readonly carry?: RunRef;
      readonly signal?: AbortSignal;
    },
  ): Promise<Workspace>;
  /**
   * Copies `paths` as committed at `base` into the directory `into`, and returns the commit's sha. Left out, `base` is
   * the default branch's tip, fetched first where the adapter fetches. The working tree is never read, and a path the
   * commit lacks is skipped. A `base` that names no commit is `invalid`. It emits nothing.
   */
  readTree(
    into: string,
    from: { readonly paths: readonly string[]; readonly base?: string; readonly signal?: AbortSignal },
  ): Promise<{ sha: string }>;
  /**
   * Brings the clone's own checkout to the remote's default branch tip, for an adapter that has a clone. It fetches
   * first, and moves nothing of the user's: only a clean checkout of the default branch with no local commit is moved,
   * by a fast-forward. `moved: false` with no `blocked` is up to date; with `blocked` it is why the clone was left as it
   * was. A fetch that fails is `unavailable`. Optional: an adapter with no clone of its own leaves it out. Emits nothing.
   */
  fastForward?(options?: {
    readonly signal?: AbortSignal;
  }): Promise<{ moved: true; from: string; to: string } | { moved: false; blocked?: string }>;
  /**
   * The run's existing workspace, once checked to be a checkout whose `HEAD` descends from `baseSha`. One that is gone,
   * or has lost its base, is `invalid`, and so is a standing workspace another run now holds. It is found where the run's
   * header records it, which may be outside the run directory. Emits nothing.
   */
  reopen(run: RunRef, from: { readonly branch: string; readonly baseSha: string }): Promise<Workspace>;
  /**
   * The working tree at `path` against `range`, as a patch that applies to the commit it is taken against: new files
   * included, ignored ones not. `range` is `<rev>`, against that commit, or `<rev>...` or `<rev>...HEAD`, against the
   * merge-base of `<rev>` and `HEAD`. Any other range, and a rev that names nothing, is `invalid`.
   */
  diff(path: string, range: string): Promise<Diff>;
  /**
   * The commits the run made past `baseSha`, oldest first, each with its sha and its committer time (`committedAt`,
   * ISO 8601): from the run's workspace `HEAD` while that workspace exists, else from its run ref. Empty when there is
   * neither, or the head is the base; a head that does not descend from `baseSha` is `invalid`. A read: it emits
   * nothing. Optional: an adapter that can't say leaves it out.
   */
  commits?(
    run: RunRef,
    from: { readonly baseSha: string },
  ): Promise<readonly { readonly sha: string; readonly committedAt: string }[]>;
  /** Removes the run's workspace unless `keep`. Emits `workspace:released`. */
  release(run: RunRef, keep: boolean): Promise<WorkspaceReleased>;
  /**
   * Removes the workspaces of ended runs under `runsDir`. A workspace it can't remove is left in `failed` with why;
   * every other ended run's is still removed. Resolves with both removed paths and failures, each sorted by path.
   */
  sweep(runsDir: string): Promise<Swept>;
  /**
   * Whether `branch` exists in the clone (`local`) and on the remote (`remote`). A read: it removes nothing and emits
   * nothing. A remote that can't be asked is `unavailable`.
   */
  branches(branch: string): Promise<{ local: boolean; remote: boolean }>;
  /**
   * Deletes `branch` from the clone (`local`) or from the remote (`remote`). `removed: false` means it was already gone.
   * A deletion git refuses, such as a branch checked out in the clone, is `unavailable`. Emits nothing.
   */
  removeBranch(branch: string, where: 'local' | 'remote'): Promise<{ removed: boolean }>;
  /** Deletes `refs/sail/runs/<runId>`. `removed: false` means it was already gone. Emits nothing. */
  removeRunRef(runId: string): Promise<{ removed: boolean }>;
  capabilities(): WorkspaceCapabilities;
}
