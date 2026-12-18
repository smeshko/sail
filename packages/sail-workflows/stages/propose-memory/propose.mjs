// Proposes the memory entry in $INPUT_PROPOSAL for the memory named in $INPUT_MEMORY. It drops the entry as `leak` or
// `leak_unchecked` when the exact scan or Jev finds it names another project, and as `same` when Jev says it repeats
// another entry on the branch. Otherwise it commits the entry on `sail/memory-<name>` in a detached worktree in the
// scratch folder, which is removed before the stage ends, pushes without force, and opens the pull request into the base
// branch (staging, or the bound `baseBranch`) with the label `needs-human`, or finds the open one. A push the host
// refuses is tried once more, on the branch as it then is. The run's own workspace is never touched. Prints the Proposed.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// The package's own lib, and the leak scan, which is the repository's rule, from its `.sail/lib`.
const lib = (name) => import(join(process.env.SAIL_PACKAGE, 'lib', name));
const { leakRequests, askNouls, yesses } = await lib('jev-check.mjs');
const { applyEntry, entriesOf, entryLines, leakHits, sameQuestions, SAME_ENTRY } = await lib('memory-proposal.mjs');
const { denylist, scanLine } = await import(join(dirname(process.env.SAIL_CONFIG), 'lib', 'leak-scan.mjs'));
const { baseBranch, needsHuman } = await lib('repository.mjs');

const read = (name) => readFileSync(process.env[name], 'utf8');
const name = read('INPUT_MEMORY').trim();
const { entry } = JSON.parse(read('INPUT_PROPOSAL'));
const { leakYes } = JSON.parse(read('INPUT_THRESHOLDS'));
const branch = `sail/memory-${name}`;
const path = `.sail/memory/${name}.yaml`;
const MAX_OTHERS = 64;
/** The branch the memory pull request goes into. */
const base = baseBranch();

/** Runs `command` and returns its status and trimmed output; stderr is passed on. */
function run(command, args, cwd) {
  const result = spawnSync(command, args, { encoding: 'utf8', cwd, maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  return { code: result.status, out: (result.stdout ?? '').trim(), err: (result.stderr ?? '').trim() };
}
const git = (cwd, ...args) => run('git', args, cwd);
const must = (result, what) => {
  if (result.code !== 0) throw new Error(`${what}: ${result.err || `exited ${result.code}`}`);
  return result.out;
};
const done = (output) => {
  console.log(JSON.stringify(output));
  process.exit(0);
};
const dropped = (reason) => done({ outcome: 'dropped', reason });

const workspace = process.cwd();
const hasOrigin = git(workspace, 'remote', 'get-url', 'origin').code === 0;

/**
 * The tip of `ref` as the remote has it, or as this repository does when there is no remote; undefined when there is none.
 * A remote that can't be read throws, so a failed fetch never passes for an absent branch.
 */
function tipOf(ref) {
  if (hasOrigin) {
    // Absence is told apart from a remote that can't be read: `--exit-code` exits 2 only for a ref that isn't there.
    const listed = git(workspace, 'ls-remote', '--exit-code', 'origin', `refs/heads/${ref}`);
    if (listed.code === 2) return undefined;
    must(listed, `ls-remote origin ${ref}`);
    must(git(workspace, 'fetch', '-q', 'origin', `refs/heads/${ref}`), `fetch origin ${ref}`);
    return must(git(workspace, 'rev-parse', 'FETCH_HEAD'), 'rev-parse FETCH_HEAD');
  }
  const found = git(workspace, 'rev-parse', '--verify', '--quiet', `refs/heads/${ref}^{commit}`);
  return found.code === 0 ? found.out : undefined;
}

/**
 * Where the commit starts: the branch's tip while its pull request is open or while it holds the base's tip, the base's
 * tip with no branch, or a commit joining the two.
 */
function startPoint() {
  const onBase = tipOf(base) ?? must(git(workspace, 'rev-parse', 'HEAD'), 'rev-parse HEAD');
  const tip = tipOf(branch);
  if (tip === undefined) return onBase;
  const open = run('sail', ['port', 'codehost', 'pull-request-from', branch], workspace);
  if (open.code !== 0) throw new Error(`pull-request-from: ${open.err}`);
  if (JSON.parse(open.out.split('\n').at(-1)) !== null) return tip;
  // A tip that already holds the base's is one another run has just pushed, before it opened its pull request: its
  // entry is kept by building on it.
  if (git(workspace, 'merge-base', '--is-ancestor', onBase, tip).code === 0) return tip;
  // A branch left with no open pull request is continued, never forced: a commit with the base's tree on both parents.
  const tree = must(git(workspace, 'rev-parse', `${onBase}^{tree}`), 'rev-parse tree');
  return must(
    git(
      workspace,
      'commit-tree',
      tree,
      '-p',
      tip,
      '-p',
      onBase,
      '-m',
      `chore(sail): continue the memory branch ${branch}`,
    ),
    'commit-tree',
  );
}

/** The memory file's text at `commit`; a memory file not there yet is an empty one. */
function memoryAt(commit) {
  const shown = git(workspace, 'show', `${commit}:${path}`);
  return shown.code === 0 ? `${shown.out}\n` : 'entries: []\n';
}

// The leak check: the exact scan, then Jev. An entry that can't be checked is not proposed.
const lines = entryLines(entry, path);
if (leakHits(lines, denylist().denied, scanLine).length > 0) dropped('leak');
const leakAsked = leakRequests(lines).map(({ state, questions }, i) =>
  askNouls(questions, state, process.env.STAGE_OUT, i === 0 ? 'jev-request.json' : `jev-request-${i + 1}.json`),
);
if (leakAsked.length === 0 || leakAsked.some((result) => !result.asked)) dropped('leak_unchecked');
const leakAnswers = Object.assign({}, ...leakAsked.map((result) => result.answers ?? {}));
if (
  yesses(
    leakAnswers,
    lines.map((_, i) => `leak-${i + 1}`),
  ).some(({ yes }) => yes >= leakYes)
)
  dropped('leak');

/** One attempt: the start, the sameness check, the commit in a detached worktree, and the push. True when it landed. */
function attempt() {
  const start = startPoint();
  const text = memoryAt(start);
  const others = entriesOf(text)
    .filter((each) => each.id !== entry.id)
    .slice(-MAX_OTHERS);
  if (others.length > 0) {
    const { state, questions, ids } = sameQuestions(entry, others);
    const asked = askNouls(questions, state, process.env.STAGE_OUT, 'jev-same-request.json');
    if (asked.asked && yesses(asked.answers, ids).some(({ yes }) => yes >= SAME_ENTRY)) dropped('same');
  }
  const scratch = join(process.env.TMPDIR ?? '/tmp', 'propose-memory');
  mkdirSync(dirname(scratch), { recursive: true });
  git(workspace, 'worktree', 'prune');
  must(git(workspace, 'worktree', 'add', '--detach', scratch, start), 'worktree add');
  try {
    mkdirSync(dirname(join(scratch, path)), { recursive: true });
    writeFileSync(join(scratch, path), applyEntry(text, entry));
    must(git(scratch, 'add', path), 'git add');
    must(git(scratch, 'commit', '-q', '-m', `chore(sail): propose the memory entry ${entry.id}`), 'git commit');
    const pushed = run('sail', ['port', 'codehost', 'push', branch], scratch);
    if (pushed.code === 0) return true;
    if (/conflict|rejected|non-fast-forward/i.test(pushed.err)) return false;
    throw new Error(`push: ${pushed.err}`);
  } finally {
    git(workspace, 'worktree', 'remove', '--force', scratch);
    git(workspace, 'worktree', 'prune');
  }
}

if (!attempt() && !attempt()) dropped('push_refused');

const body = join(process.env.STAGE_OUT, 'memory-pr-body.md');
writeFileSync(
  body,
  `## Summary\n\nEntries agents proposed for the \`${name}\` memory, one commit each. Merge to load them in later runs; delete an entry's lines to refuse it.\n\nThis pull request is opened and extended by sail, and a person merges it.\n`,
);
const opened = run(
  'sail',
  [
    'port',
    'codehost',
    'open-pull-request',
    '--base',
    base,
    '--head',
    branch,
    '--title',
    `chore(sail): memory entries for ${name}`,
    '--body-file',
    body,
    '--label',
    needsHuman(),
  ],
  workspace,
);
if (opened.code !== 0) throw new Error(`open-pull-request: ${opened.err}`);
const pr = JSON.parse(opened.out.split('\n').at(-1));
done({ outcome: 'proposed', id: entry.id, pr: pr.number, url: pr.url });
