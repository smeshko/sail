// The fake Workspace port: detached worktrees of a local git repository standing in for the remote, one per run at
// `<runDir>/workspace` (D12), started from the run's branch when the repository has it and else from the default
// branch, kept apart by the shared branch leases (D9). It runs on the same plumbing as
// `git-worktree` (src/adapters/workspace/git.ts) and differs from it in three things: it fetches nothing, its remote is
// a constant (`fake://origin` unless set), and its definition keeps leases beside the repository's runs rather than
// machine-wide. The branch is never checked out: a workspace records it for the later push of `HEAD:<branch>`, so only
// the lease keeps two runs of one branch apart (ADR-0018). `holder()` reads the same leases. Its repository is both clone
// and remote, so a branch in it reads as both the local and the remote branch, and removing it removes both.
import { basename } from 'node:path';
import type { ProviderEvent } from '../../events/types';
import { PortError } from '../../ports/errors';
import type { ProviderOptions } from '../../ports/ticket-source';
import type { WorkspacePort } from '../../ports/workspace';
import { defaultLeasesDir, heldLease, releaseLease, takeLease } from '../leases';
import {
  carriedHead,
  copyTree,
  deleteLocalBranch,
  deleteRunRef,
  diffWorkingTree,
  hasLocalBranch,
  releaseWorktree,
  reopenWorktree,
  resolveCommit,
  runCommits,
  sweepEnded,
  workspaceOf,
} from '../workspace/git';
import { isStandingPath, releaseStanding, reopenStanding, startWorkspace } from '../workspace/standing-tree';

/** The remote the fake reports when none is set. */
export const FAKE_REMOTE = 'fake://origin';

export interface FakeWorkspaceOptions extends ProviderOptions {
  /** The local git repository that stands in for the remote. */
  readonly repo: string;
  /** The remote `repository()` reports, which keys the leases. `fake://origin` when left out. */
  readonly remote?: string;
  /** The branch a workspace starts from when `create()` is given no base. `main` when left out. */
  readonly defaultBranch?: string;
  /** Where leases live. `defaultLeasesDir(env)` when left out. */
  readonly leasesDir?: string;
  /** The environment for the git the fake runs. */
  readonly env?: Readonly<Record<string, string>>;
  /** Keep standing workspaces between runs of a workflow, as `git-worktree`'s option does. Off when left out. */
  readonly standing?: boolean;
}

export function createFakeWorkspace(options: FakeWorkspaceOptions): WorkspacePort {
  const now = () => options.now?.() ?? new Date();
  const emit = (event: ProviderEvent) => options.emit?.(event);
  const leasesDir = () => options.leasesDir ?? defaultLeasesDir(options.env ?? process.env);
  const { repo, env } = options;
  const defaultBranch = options.defaultBranch ?? 'main';

  return {
    name: 'fake',
    async repository() {
      return { url: options.remote ?? FAKE_REMOTE, defaultBranch, raw: null };
    },
    async lease(remote, branch, holder) {
      const result = takeLease(leasesDir(), remote, branch, holder, now());
      if (result.leased && !holder.suspended) {
        emit({ type: 'workspace:leased', remote, branch, ...(result.took === undefined ? {} : { took: result.took }) });
      }
      return result;
    },
    async releaseLease(remote, branch, runId) {
      const result = releaseLease(leasesDir(), remote, branch, runId);
      if (result.released) emit({ type: 'workspace:lease_released', remote, branch });
      return result;
    },
    async holder(remote, branch) {
      return heldLease(leasesDir(), remote, branch);
    },
    async create(run, { base, branch, fallback, carry }) {
      const started = now().getTime();
      // A branch already in the repository, which stands in for the remote, is continued rather than restarted.
      base ??= resolveCommit(repo, `refs/heads/${branch}`, env) ? `refs/heads/${branch}` : (fallback ?? defaultBranch);
      const baseSha = resolveCommit(repo, base, env);
      if (baseSha === undefined) throw new PortError('workspace', 'create', 'invalid', `${base} names no commit`);
      const startSha = carry === undefined ? undefined : carriedHead(repo, carry, baseSha, env);
      const made = startWorkspace({
        repo,
        run,
        sha: startSha ?? baseSha,
        standing: options.standing === true,
        ...(env === undefined ? {} : { env }),
        ...(options.standing === true ? { now: now() } : {}),
      });
      const { path } = made;
      const carried = startSha === undefined ? {} : { startSha };
      const standing = {
        ...(made.standing === undefined ? {} : { standing: made.standing }),
        ...(made.skipped === undefined ? {} : { skipped: [...made.skipped] }),
      };
      emit({
        type: 'workspace:created',
        path,
        branch,
        baseSha,
        ...carried,
        ...standing,
        durationMs: Math.max(0, now().getTime() - started),
      });
      return { path, branch, baseSha, ...carried, raw: made.raw };
    },
    async readTree(into, { paths, base = defaultBranch }) {
      const sha = resolveCommit(repo, base, env);
      if (sha === undefined) throw new PortError('workspace', 'readTree', 'invalid', `${base} names no commit`);
      copyTree(repo, sha, paths, into, env);
      return { sha };
    },
    async fastForward() {
      return { moved: false };
    },
    async reopen(run, { branch, baseSha }) {
      const path = workspaceOf(run, 'reopen');
      return isStandingPath(run, path)
        ? reopenStanding(run, path, { branch, baseSha }, env, now())
        : reopenWorktree(path, branch, baseSha, env);
    },
    async diff(path, range) {
      return diffWorkingTree(path, range, env);
    },
    async release(run, keep) {
      const path = workspaceOf(run, 'release');
      if (keep) {
        emit({ type: 'workspace:released', path, kept: keep });
        return { path, kept: keep, raw: null };
      }
      if (isStandingPath(run, path)) {
        const { raw, ...commits } = releaseStanding(repo, run, path, env);
        emit({ type: 'workspace:released', path, kept: true, ...commits });
        return { path, kept: true, ...commits, raw };
      }
      const { raw, ...commits } = releaseWorktree(repo, run, 'release', env);
      emit({ type: 'workspace:released', path, kept: keep, ...commits });
      return { path, kept: keep, ...commits, raw };
    },
    async sweep(runsDir) {
      const swept = sweepEnded(runsDir, (runDir) =>
        releaseWorktree(repo, { runId: basename(runDir), runDir }, 'sweep', env),
      );
      return { ...swept, raw: null };
    },
    async branches(branch) {
      const there = hasLocalBranch(repo, branch, env);
      return { local: there, remote: there };
    },
    async removeBranch(branch, where) {
      return where === 'local' ? deleteLocalBranch(repo, branch, env) : { removed: false };
    },
    async commits(run, from) {
      return runCommits(repo, run, from.baseSha, env);
    },
    async removeRunRef(runId) {
      return deleteRunRef(repo, runId, env);
    },
    capabilities: () => ({ keep: true, sweep: true }),
  };
}
