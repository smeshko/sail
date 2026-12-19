// sail's own propose-memory stage, run as a script on the fakes (ADW-628): it commits a proposed memory entry on the
// standing memory pull request's branch, opens that pull request once, and drops an entry that leaks, repeats another or
// meets a push the host refuses twice.
import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nouls, OWN_PACKAGE, writeOwnSail } from '../helpers/own-sail';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '..', '..');
const BRANCH = 'sail/memory-review';
const FILE = '.sail/memory/review.yaml';

const entry = (id: string, memory = 'Say so in the report.') => ({
  id,
  memory,
  source: 'ADW-628',
  when: { keywords: ['report'] },
});

/** The Jev seed that answers every leak and sameness question with a clear no, except `over`. */
const jev = (over: Record<string, number> = {}) =>
  nouls({
    ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`leak-${i + 1}`, 0.05])),
    ...Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`same-${i + 1}`, 0.05])),
    ...over,
  });

/** A repository with sail's own `.sail/` on the fakes, an empty `review` memory, and a `staging` branch. */
function prepare(repo: TempRepo, options: { jev?: object; memory?: string } = {}): void {
  writeOwnSail(repo, { jev: options.jev ?? jev() });
  // The copy's memories are empty already.
  if (options.memory !== undefined) {
    writeFileSync(join(repo.dir, FILE), options.memory);
    repo.git('add', FILE);
    repo.git('commit', '-q', '-m', 'a review memory');
  }
  repo.git('branch', 'staging');
}

interface Proposed {
  outcome: string;
  id?: string;
  pr?: number;
  url?: string;
  reason?: string;
}

let runs = 0;

/** Runs the stage in `repo` for `proposal`; `moves` is how many times the branch is moved just before a push. */
function propose(
  repo: TempRepo,
  proposal: object,
  moves = 0,
): { code: number | null; output: Proposed; stderr: string } {
  runs++;
  const out = join(repo.home, `out-${runs}`);
  mkdirSync(out, { recursive: true });
  const scratch = join(repo.home, 'tmp');
  mkdirSync(scratch, { recursive: true });
  const inputs: Record<string, string> = {};
  for (const [name, text] of [
    ['INPUT_MEMORY', 'review\n'],
    ['INPUT_PROPOSAL', JSON.stringify({ memory: 'review', entry: proposal })],
    ['INPUT_THRESHOLDS', JSON.stringify({ leakYes: 0.65 })],
  ] as const) {
    inputs[name] = join(out, `${name}.in`);
    writeFileSync(inputs[name], text);
  }
  // A `sail` in front of the real one that moves the branch to a commit of another writer before a push, `moves` times.
  const shim = join(repo.home, 'shim');
  mkdirSync(shim, { recursive: true });
  const counter = join(repo.home, 'moves');
  writeFileSync(counter, `${moves}\n`);
  writeFileSync(
    join(shim, 'sail'),
    [
      '#!/bin/sh',
      'if [ "$1 $2 $3" = "port codehost push" ] && [ "$(cat "$MOVES")" -gt 0 ]; then',
      '  n=$(cat "$MOVES"); echo $((n-1)) > "$MOVES"',
      '  tree=$(git -C "$MAIN" rev-parse "staging^{tree}")',
      '  c=$(git -C "$MAIN" commit-tree "$tree" -p staging -m "another writer $n")',
      `  git -C "$MAIN" update-ref refs/heads/${BRANCH} "$c"`,
      'fi',
      `exec "${join(ROOT, 'bin', 'sail')}" "$@"`,
      '',
    ].join('\n'),
  );
  chmodSync(join(shim, 'sail'), 0o755);
  const child = Bun.spawnSync([join(OWN_PACKAGE, 'stages', 'propose-memory', 'run.sh')], {
    cwd: repo.dir,
    env: {
      ...repo.env,
      ...inputs,
      MOVES: counter,
      MAIN: repo.dir,
      PATH: `${shim}:${join(ROOT, 'bin')}:${repo.env.PATH ?? ''}`,
      SAIL_BUN: process.execPath,
      SAIL_CONFIG: join(repo.dir, '.sail', 'project.yaml'),
      SAIL_PACKAGE: OWN_PACKAGE,
      SAIL_HOME: repo.home,
      STAGE_OUT: out,
      TMPDIR: scratch,
    },
  });
  const last = child.stdout.toString().trim().split('\n').at(-1) ?? 'null';
  return {
    code: child.exitCode,
    output: child.exitCode === 0 ? JSON.parse(last) : null,
    stderr: child.stderr.toString(),
  };
}

const world = (repo: TempRepo) => JSON.parse(readFileSync(join(repo.dir, '.sail-runs', 'fake', 'prs.json'), 'utf8'));
const memoryPulls = (repo: TempRepo) => world(repo).pullRequests.filter((pr: { head: string }) => pr.head === BRANCH);
const onBranch = (repo: TempRepo) =>
  repo.git('log', '--format=%s', `staging..${BRANCH}`).trim().split('\n').filter(Boolean);
const memoryOn = (repo: TempRepo, ref: string) => repo.git('show', `${ref}:${FILE}`);

test('with no pull request open, the stage pushes sail/memory-review from staging and opens one pull request labelled needs-human', async () => {
  await withTempRepo((repo) => {
    prepare(repo);
    const head = repo.git('rev-parse', 'HEAD');
    const run = propose(repo, entry('demo-entry'));
    expect(run).toMatchObject({ code: 0, output: { outcome: 'proposed', id: 'demo-entry' } });
    expect(onBranch(repo)).toEqual(['chore(sail): propose the memory entry demo-entry']);
    expect(repo.git('diff', '--name-only', `staging..${BRANCH}`).trim()).toBe(FILE);
    expect(memoryOn(repo, BRANCH)).toContain('id: "demo-entry"');
    const [pull, ...more] = memoryPulls(repo);
    expect(more).toEqual([]);
    expect(pull).toMatchObject({ base: 'staging', state: 'open' });
    expect(pull.labels).toEqual(['needs-human']);
    expect(run.output.pr).toBe(pull.number);
    // The run's workspace is as it was, and no worktree of the stage is left.
    expect(repo.git('rev-parse', 'HEAD')).toBe(head);
    expect(repo.git('status', '--porcelain', '--', '.sail', 'AGENTS.md').trim()).toBe('');
    expect(repo.git('worktree', 'list').trim().split('\n')).toHaveLength(1);
  });
}, 60_000);

test('with one open, a second entry is a commit on the branch and opens no second pull request', async () => {
  await withTempRepo((repo) => {
    prepare(repo);
    propose(repo, entry('first-entry'));
    const second = propose(repo, entry('second-entry', 'Name the file in the report.'));
    expect(second).toMatchObject({ code: 0, output: { outcome: 'proposed', id: 'second-entry' } });
    expect(onBranch(repo)).toEqual([
      'chore(sail): propose the memory entry second-entry',
      'chore(sail): propose the memory entry first-entry',
    ]);
    expect(memoryPulls(repo)).toHaveLength(1);
    const text = memoryOn(repo, BRANCH);
    expect(text.indexOf('first-entry')).toBeLessThan(text.indexOf('second-entry'));
  });
}, 60_000);

test('a branch moved between the fetch and the push is fetched again and pushed once more, the entry on its new tip', async () => {
  await withTempRepo((repo) => {
    prepare(repo);
    const run = propose(repo, entry('demo-entry'), 1);
    expect(run).toMatchObject({ code: 0, output: { outcome: 'proposed', id: 'demo-entry' } });
    expect(onBranch(repo).filter((subject) => subject.startsWith('chore(sail): propose'))).toEqual([
      'chore(sail): propose the memory entry demo-entry',
    ]);
    expect(onBranch(repo).some((subject) => subject.includes('another writer'))).toBe(true);
  });
}, 60_000);

test('a branch moved twice drops the entry as push_refused, and the branch holds no commit of this run', async () => {
  await withTempRepo((repo) => {
    prepare(repo);
    const run = propose(repo, entry('demo-entry'), 2);
    expect(run).toMatchObject({ code: 0, output: { outcome: 'dropped', reason: 'push_refused' } });
    expect(run.output.id).toBeUndefined();
    expect(onBranch(repo).some((subject) => subject.includes('propose the memory entry'))).toBe(false);
    expect(memoryPulls(repo)).toEqual([]);
  });
}, 60_000);

test('an entry naming another tracker is dropped as leak, with no id in the output, and nothing is pushed', async () => {
  await withTempRepo((repo) => {
    prepare(repo);
    const run = propose(repo, entry('demo-entry', 'Follow JIRA-123 for the rule.'));
    expect(run.code).toBe(0);
    expect(run.output).toEqual({ outcome: 'dropped', reason: 'leak' });
    expect(repo.git('branch', '--list', BRANCH).trim()).toBe('');
  });
}, 60_000);

test('an entry Jev calls a leak is dropped as leak, and one Jev cannot be asked about as leak_unchecked', async () => {
  await withTempRepo((repo) => {
    prepare(repo, { jev: jev({ 'leak-2': 0.9 }) });
    expect(propose(repo, entry('demo-entry')).output).toEqual({ outcome: 'dropped', reason: 'leak' });
  });
  await withTempRepo((repo) => {
    prepare(repo, { jev: jev({ 'leak-1': 0.1 }) });
    // No Jev in the configuration: the question can't be asked.
    const config = join(repo.dir, '.sail', 'project.yaml');
    writeFileSync(config, readFileSync(config, 'utf8').replace(/ {2}jev:.*\n/, ''));
    const run = propose(repo, entry('demo-entry'));
    expect(run.output).toEqual({ outcome: 'dropped', reason: 'leak_unchecked' });
    expect(repo.git('branch', '--list', BRANCH).trim()).toBe('');
  });
}, 90_000);

const WITH_ONE =
  'entries:\n  - id: old-entry\n    memory: Say so in the report.\n    source: ADW-1\n    when: { keywords: [report] }\n';

test('an entry Jev says repeats another on the branch is dropped as same, and one it says differs is proposed beside it', async () => {
  await withTempRepo((repo) => {
    prepare(repo, { jev: jev({ 'same-1': 0.8 }), memory: WITH_ONE });
    expect(propose(repo, entry('new-entry')).output).toEqual({ outcome: 'dropped', reason: 'same' });
    expect(repo.git('branch', '--list', BRANCH).trim()).toBe('');
  });
  await withTempRepo((repo) => {
    prepare(repo, { jev: jev({ 'same-1': 0.79 }), memory: WITH_ONE });
    expect(propose(repo, entry('new-entry')).output).toMatchObject({ outcome: 'proposed', id: 'new-entry' });
    const text = memoryOn(repo, BRANCH);
    expect(text).toContain('old-entry');
    expect(text).toContain('new-entry');
  });
}, 90_000);

test('an entry with the id of one on the branch replaces it, and is not compared with itself', async () => {
  await withTempRepo((repo) => {
    prepare(repo, { jev: jev({ 'same-1': 0.99 }), memory: WITH_ONE });
    const run = propose(repo, entry('old-entry', 'Say so in the report, and cite the file.'));
    expect(run.output).toMatchObject({ outcome: 'proposed', id: 'old-entry' });
    const text = memoryOn(repo, BRANCH);
    expect(text.match(/id: "?old-entry"?$/gm)).toHaveLength(1);
    expect(text).toContain('cite the file');
  });
}, 60_000);

test('a branch left with no open pull request is continued without force: its old tip kept, staging joined, one pull request opened', async () => {
  await withTempRepo((repo) => {
    prepare(repo);
    // A refused pull request's branch, from an older staging, and staging moved on since.
    repo.git('branch', BRANCH, 'staging');
    repo.git('worktree', 'add', '-q', '--detach', join(repo.home, 'old'), BRANCH);
    writeFileSync(
      join(repo.home, 'old', FILE),
      'entries:\n  - id: "refused"\n    memory: "Refused."\n    source: "ADW-1"\n    when:\n      keywords: ["x"]\n',
    );
    repo.git('-C', join(repo.home, 'old'), 'commit', '-q', '-am', 'a refused entry');
    const oldTip = repo.git('-C', join(repo.home, 'old'), 'rev-parse', 'HEAD');
    repo.git('update-ref', `refs/heads/${BRANCH}`, oldTip);
    repo.git('worktree', 'remove', '--force', join(repo.home, 'old'));
    writeFileSync(join(repo.dir, 'later.txt'), 'later\n');
    repo.git('add', 'later.txt');
    repo.git('commit', '-q', '-m', 'staging moves on');
    repo.git('branch', '-f', 'staging', 'HEAD');
    const { code, output, stderr } = propose(repo, entry('fresh-entry'));
    expect({ code, stderr: code === 0 ? '' : stderr }).toEqual({ code: 0, stderr: '' });
    expect(output.outcome).toBe('proposed');
    expect(repo.git('merge-base', '--is-ancestor', oldTip, BRANCH)).toBe('');
    expect(repo.git('merge-base', '--is-ancestor', 'staging', BRANCH)).toBe('');
    const ids = (Bun.YAML.parse(memoryOn(repo, BRANCH)) as { entries: { id: string }[] }).entries.map((e) => e.id);
    expect(ids).toEqual(['fresh-entry']);
    expect(memoryPulls(repo)).toHaveLength(1);
  });
}, 90_000);

test("a branch another run just pushed, ahead of staging with no pull request open yet, keeps that run's entry", async () => {
  await withTempRepo((repo) => {
    prepare(repo);
    const first = propose(repo, entry('first-entry'));
    expect(first.output.outcome).toBe('proposed');
    // The window between the other run's push and its open-pull-request: the branch is there and no pull request is.
    const file = join(repo.dir, '.sail-runs', 'fake', 'prs.json');
    const state = JSON.parse(readFileSync(file, 'utf8'));
    state.pullRequests = state.pullRequests.filter((pr: { head: string }) => pr.head !== BRANCH);
    writeFileSync(file, JSON.stringify(state));
    const second = propose(repo, entry('second-entry', 'Name the file in the finding.'));
    expect(second.output.outcome).toBe('proposed');
    const ids = (Bun.YAML.parse(memoryOn(repo, BRANCH)) as { entries: { id: string }[] }).entries.map((e) => e.id);
    expect(ids).toEqual(['first-entry', 'second-entry']);
  });
}, 90_000);

test('with an origin whose staging cannot be fetched, the stage fails rather than start the branch from HEAD', async () => {
  await withTempRepo((repo) => {
    prepare(repo);
    repo.git('remote', 'add', 'origin', join(repo.home, 'no-such-remote.git'));
    const { code } = propose(repo, entry('demo-entry'));
    expect(code).not.toBe(0);
    expect(repo.git('branch', '--list', BRANCH)).toBe('');
  });
}, 90_000);
