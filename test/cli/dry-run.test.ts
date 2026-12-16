// `sail <ticket> --dry-run`, in process through run(), on a copy of the fixture repository: the start's whole preflight
// and the roster it would freeze, printed, with nothing written. Each case has a temp repository of its own, since a
// dry run claims its `.sail/` for the process as a start does. The command runs with `SAIL_HOME` in the repository's
// own HOME, so the machine registry it must not write is the temp HOME's.
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { rosterSource, rosterText } from '../../src/cli/commands/dry-run';
import { EXIT_OK, EXIT_REFUSED, EXIT_WAITING } from '../../src/cli/exit-codes';
import type { RunHeader } from '../../src/engine/run-header';
import { fakeAdapters } from '../helpers/adapters';
import { copyFixture, edit, patchTicket, withSettings } from '../helpers/fixture';
import { type Captured, runCaptured } from '../helpers/run-captured';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const WORKFLOW = 'workflows/ticket-to-pr/workflow.ts';
const BRANCH = 'sail/FAKE-1-add-a-shout-flag-to-the-greet-command';
const HOLDER = 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N';
const NOTHING_WRITTEN = 'dry run: nothing was written: no run directory, workspace, lease, claim or comment';

/** The fixture's roster, as `sail FAKE-1 --dry-run` prints it. */
const ROSTER = [
  'ticket-to-pr@1 on FAKE-1: Add a --shout flag to the greet command (Todo)',
  `  branch    ${BRANCH}`,
  '  adapters  ticketSource fake (builtin), codeHost fake (builtin), harness fake (builtin), workspace fake (builtin)',
  '  budget    run $25, 90 min',
  'intake ticket  builtin',
  '  produces  ticket.json, brief.md',
  'stage implement  agent  repo:.sail/stages/implement',
  '  model     claude-sonnet-5',
  '  budget    60 turns, $5, 20 min',
  '  produces  diff.patch',
  '  read      **',
  '  write     src/**, test/**, $STAGE_OUT/**',
  '  commands  bun test*, git add *, git commit *, git diff *',
  '  tools     read, write, edit, execute',
  'stage publish  steps  repo:.sail/workflows/ticket-to-pr/stages/publish',
  '  step describe  agent',
  '    model     claude-sonnet-5',
  '    budget    20 turns, $1, 5 min',
  '    produces  pr-body.md',
  '    read      **',
  '    write     $STAGE_OUT/**',
  '    commands  git log *, git diff *',
  '    tools     read, write, edit, execute',
  '  step open  script',
  'stage self-review  agent  repo:.sail/workflows/ticket-to-pr/stages/self-review',
  '  model     claude-opus-5-5',
  '  budget    30 turns, $2, 10 min',
  '  produces  review.md',
  '  read      **',
  '  write     $STAGE_OUT/**',
  '  commands  git log *, git diff *',
  '  tools     read, write, edit, execute',
  'stage spec  agent  repo:.sail/workflows/ticket-to-pr/stages/spec',
  '  model     claude-opus-5-5',
  '  budget    40 turns, $2, 10 min',
  '  produces  spec.md',
  '  read      **',
  '  write     $STAGE_OUT/**',
  '  commands  git log *, git diff *',
  '  tools     read, write, edit, execute',
  'stage tests  script  repo:.sail/stages/tests',
  '  produces  junit.xml',
  '  exit      passed 0, failed 1',
  NOTHING_WRITTEN,
  '',
].join('\n');

/** What a dry run must leave as it was: every file but `.git/`'s, the worktrees, git's status, and the registry. */
function traces(repo: TempRepo) {
  const glob = new Bun.Glob('**/*');
  const files = [...glob.scanSync({ cwd: repo.dir, dot: true, onlyFiles: true })]
    .filter((file) => !file.startsWith('.git/'))
    .sort();
  return {
    files,
    worktrees: repo.git('worktree', 'list', '--porcelain'),
    status: repo.git('status', '--porcelain'),
    registry: existsSync(join(repo.home, '.sail')),
  };
}

/** `sail <argv>` in a fresh copy of the fixture changed by `prepare`, with what it left behind before and after. */
async function dryIn(
  argv: string[],
  prepare: (repo: TempRepo) => Promise<void> | void = () => undefined,
): Promise<Captured & { before: ReturnType<typeof traces>; after: ReturnType<typeof traces> }> {
  return withTempRepo(async (repo) => {
    copyFixture(repo.dir);
    await prepare(repo);
    const before = traces(repo);
    const env = { ...repo.env, SAIL_HOME: join(repo.home, '.sail') };
    const captured = await runCaptured(argv, repo.dir, { env });
    return { ...captured, before, after: traces(repo) };
  });
}

/** Leases the fixture's FAKE-1 branch to a run of this process, as a live start would hold it. */
async function leaseBranch(repo: TempRepo): Promise<void> {
  const { workspace } = (await fakeAdapters(repo.dir)).ports;
  const runDir = join(repo.dir, '.sail-runs', HOLDER);
  const taken = await workspace.lease('fake://origin', BRANCH, { runId: HOLDER, runDir, pid: process.pid });
  if (!taken.leased) throw new Error('the branch was already leased');
}

test('sail FAKE-1 --dry-run prints the roster the run would freeze and exits 0, and leaves the files, worktrees, git status and registry as they were', async () => {
  const { code, stdout, stderr, before, after } = await dryIn(['FAKE-1', '--dry-run']);
  expect({ code, stdout, stderr }).toEqual({ code: EXIT_OK, stdout: ROSTER, stderr: '' });
  expect(after).toEqual(before);
  expect([after.files.some((file) => file.startsWith('.sail-runs/')), after.registry]).toEqual([false, false]);
}, 60_000);

test('--dry-run prints the system file and its mode under a stage that names one, and under no other', async () => {
  const { code, stdout } = await dryIn(['FAKE-1', '--dry-run'], (repo) => {
    const sail = join(repo.dir, '.sail');
    edit(
      sail,
      'workflows/ticket-to-pr/stages/spec/stage.ts',
      "model: 'deep',",
      "model: 'deep', system: './system.md', systemMode: 'replace',",
    );
    edit(sail, 'stages/implement/stage.ts', "prompt: './prompt.md',", "prompt: './prompt.md', system: './system.md',");
  });
  expect(code).toBe(EXIT_OK);
  const lines = stdout.split('\n');
  const at = (stage: string) => lines.findIndex((line) => line.startsWith(`stage ${stage}  `));
  expect(lines[at('spec') + 2]).toBe('  system    ./system.md (replace)');
  expect(lines[at('implement') + 2]).toBe('  system    ./system.md (append)');
  expect(lines.filter((line) => line.includes('system '))).toHaveLength(2);
}, 60_000);

test.each<[string, string, (repo: TempRepo) => Promise<void> | void, string]>([
  [
    'a ticket that is not designated',
    'FAKE-3',
    () => undefined,
    "sail FAKE-3: the ticket is not designated: it carries no 'sail' label. --force runs it anyway\n",
  ],
  [
    'a ticket already In Progress',
    'FAKE-2',
    () => undefined,
    'sail FAKE-2: the ticket is already claimed: it is In Progress. --force runs it anyway\n',
  ],
  [
    'a branch a live run holds',
    'FAKE-1',
    leaseBranch,
    `sail FAKE-1: the branch ${BRANCH} is leased by run ${HOLDER} (starting)\n`,
  ],
])(
  '--dry-run on %s exits 3 with the refusal of a start, and writes nothing',
  async (_, ticket, prepare, refusal) => {
    const { code, stdout, stderr, before, after } = await dryIn([ticket, '--dry-run'], prepare);
    expect({ code, stdout, stderr }).toEqual({ code: EXIT_REFUSED, stdout: '', stderr: refusal });
    expect(after).toEqual(before);
  },
  60_000,
);

test('--dry-run on a workflow with a type error prints it where it is, then exits 3 with the refusal of a start, and writes nothing', async () => {
  const { code, stdout, stderr, before, after } = await dryIn(['FAKE-1', '--dry-run'], (repo) => {
    edit(
      join(repo.dir, '.sail'),
      WORKFLOW,
      "import { workflow } from 'sail';",
      "import { workflow } from 'sail';\nconst bad: number = 'x';\nexport const unused = bad;",
    );
  });
  const [diagnostic, refusal, ...rest] = stderr.split('\n');
  expect(diagnostic).toMatch(/^\.sail\/workflows\/ticket-to-pr\/workflow\.ts:\d+:\d+ {2}TS2322 {2}/);
  expect({ code, stdout, refusal, rest }).toEqual({
    code: EXIT_REFUSED,
    stdout: '',
    refusal: 'sail FAKE-1: 1 type error in .sail/workflows/ticket-to-pr/workflow.ts',
    rest: [''],
  });
  expect(after).toEqual(before);
}, 60_000);

test('--dry-run --force on a ticket that is not designated exits 0 and lists designation as forced', async () => {
  const { code, stdout, stderr, after } = await dryIn(['FAKE-3', '--dry-run', '--force']);
  expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
  expect(stdout.split('\n').slice(0, 5)).toEqual([
    'ticket-to-pr@1 on FAKE-3: Document the greet command (Todo)',
    '  branch    sail/FAKE-3-document-the-greet-command',
    '  adapters  ticketSource fake (builtin), codeHost fake (builtin), harness fake (builtin), workspace fake (builtin)',
    '  budget    run $25, 90 min',
    '  forced    designation',
  ]);
  expect(after.files.some((file) => file.startsWith('.sail-runs/'))).toBe(false);
}, 60_000);

test('--dry-run --until spec exits 0 with the roster, and --until naming no stage exits 3 with the refusal of a start', async () => {
  const fits = await dryIn(['FAKE-1', '--dry-run', '--until', 'spec']);
  expect({ code: fits.code, stdout: fits.stdout, stderr: fits.stderr }).toEqual({
    code: EXIT_OK,
    stdout: ROSTER,
    stderr: '',
  });
  const unfit = await dryIn(['FAKE-1', '--dry-run', '--until', 'nope']);
  expect({ code: unfit.code, stdout: unfit.stdout, stderr: unfit.stderr }).toEqual({
    code: EXIT_REFUSED,
    stdout: '',
    stderr:
      "sail FAKE-1: --until names 'nope', which is no stage of workflow 'ticket-to-pr': its stages are implement, publish, self-review, spec, tests\n",
  });
  expect(unfit.after).toEqual(unfit.before);
}, 60_000);

test('--dry-run with --dispatch is refused with exit 3, and writes nothing', async () => {
  const { code, stdout, stderr, before, after } = await dryIn([
    'FAKE-1',
    '--dry-run',
    '--dispatch',
    `FAKE-1-${'0'.repeat(26)}`,
  ]);
  expect({ code, stdout, stderr }).toEqual({
    code: EXIT_REFUSED,
    stdout: '',
    stderr: "sail FAKE-1: --dry-run and --dispatch can't be combined\n",
  });
  expect(after).toEqual(before);
}, 60_000);

test('--dry-run with --head-sha is refused with exit 3, and writes nothing', async () => {
  const { code, stdout, stderr, before, after } = await dryIn(['FAKE-1', '--dry-run', '--head-sha', '0'.repeat(40)]);
  expect({ code, stdout, stderr }).toEqual({
    code: EXIT_REFUSED,
    stdout: '',
    stderr: "sail FAKE-1: --dry-run and --head-sha can't be combined\n",
  });
  expect(after).toEqual(before);
}, 60_000);

test('--dry-run prints a stage of several steps as its steps, each with what it declares', async () => {
  const { code, stdout } = await dryIn(['FAKE-1', '--dry-run']);
  const lines = stdout.split('\n');
  const from = lines.indexOf('stage publish  steps  repo:.sail/workflows/ticket-to-pr/stages/publish');
  const to = lines.findIndex((line, i) => i > from && line.startsWith('stage '));
  expect([code, lines.slice(from, to)]).toEqual([
    EXIT_OK,
    [
      'stage publish  steps  repo:.sail/workflows/ticket-to-pr/stages/publish',
      '  step describe  agent',
      '    model     claude-sonnet-5',
      '    budget    20 turns, $1, 5 min',
      '    produces  pr-body.md',
      '    read      **',
      '    write     $STAGE_OUT/**',
      '    commands  git log *, git diff *',
      '    tools     read, write, edit, execute',
      '  step open  script',
    ],
  ]);
}, 60_000);

test('the usage lists --dry-run among the options of a start from a ticket', async () => {
  const { stdout } = await runCaptured(['--help']);
  const block = stdout.split('\n\n').find((part) => part.startsWith('Starting a run from a ticket:')) ?? '';
  expect(block).toMatch(
    /^ {2}--dry-run {2,}Runs every check a start runs and prints the roster it would freeze; writes nothing$/m,
  );
});

test('--dry-run prints a harness field under the model of a stage whose alias names a named harness, and none for the others', async () => {
  const { code, stdout } = await dryIn(['FAKE-1', '--dry-run'], (repo) => {
    const sail = join(repo.dir, '.sail');
    edit(
      sail,
      'project.yaml',
      'harness: { use: fake }',
      'harness: { use: fake }\n  harnesses: { second: { use: fake } }',
    );
    edit(sail, 'project.yaml', 'deep: claude-opus-5-5', 'deep: { harness: second, model: claude-opus-5-5 }');
  });
  expect(code).toBe(EXIT_OK);
  expect(stdout).toBe(
    ROSTER.replaceAll('  model     claude-opus-5-5\n', '  model     claude-opus-5-5\n  harness   second\n').replace(
      'workspace fake (builtin)\n',
      'workspace fake (builtin), harnesses.second fake (builtin)\n',
    ),
  );
}, 60_000);

test('--dry-run prints an effort field under the model of the agent step that sets one, and none for the others', async () => {
  const { code, stdout } = await dryIn(['FAKE-1', '--dry-run'], (repo) => {
    const sail = join(repo.dir, '.sail');
    edit(sail, 'workflows/ticket-to-pr/stages/spec/stage.ts', "model: 'deep',", "model: 'deep', effort: 'medium',");
  });
  expect(code).toBe(EXIT_OK);
  const specModel = 'stage spec  agent  repo:.sail/workflows/ticket-to-pr/stages/spec\n  model     claude-opus-5-5\n';
  expect(ROSTER).toContain(specModel);
  expect(stdout).toBe(ROSTER.replace(specModel, `${specModel}  effort    medium\n`));
}, 60_000);

test("--dry-run prints the effort of a step's alias when the step sets none", async () => {
  const { code, stdout } = await dryIn(['FAKE-1', '--dry-run'], (repo) => {
    edit(
      join(repo.dir, '.sail'),
      'project.yaml',
      'deep: claude-opus-5-5',
      'deep: { model: claude-opus-5-5, effort: high }',
    );
  });
  expect(code).toBe(EXIT_OK);
  const specModel = 'stage spec  agent  repo:.sail/workflows/ticket-to-pr/stages/spec\n  model     claude-opus-5-5\n';
  expect(stdout).toContain(`${specModel}  effort    high\n`);
}, 60_000);

test('--dry-run prints the price of a priced alias under its stage, in dollars per million tokens', async () => {
  const { code, stdout } = await dryIn(['FAKE-1', '--dry-run'], (repo) => {
    edit(
      join(repo.dir, '.sail'),
      'project.yaml',
      'deep: claude-opus-5-5',
      'deep: { model: claude-opus-5-5, price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }',
    );
  });
  expect(code).toBe(EXIT_OK);
  const specModel = 'stage spec  agent  repo:.sail/workflows/ticket-to-pr/stages/spec\n  model     claude-opus-5-5\n';
  expect(stdout).toContain(`${specModel}  price     3/15/0.3/3.75 per million tokens (in/out/read/write)\n`);
}, 60_000);

const waitOnFake2 = (repo: TempRepo) => patchTicket(join(repo.dir, '.sail'), 'FAKE-1', { prerequisites: ['FAKE-2'] });

test('--dry-run on a ticket with an open prerequisite exits 5 naming it, and writes nothing', async () => {
  const { code, stdout, stderr, before, after } = await dryIn(['FAKE-1', '--dry-run'], waitOnFake2);
  expect({ code, stdout, stderr }).toEqual({
    code: EXIT_WAITING,
    stdout: '',
    stderr:
      'sail FAKE-1: the ticket waits on FAKE-2, a prerequisite that is not Done or Canceled. --ignore-prerequisites runs it anyway\n',
  });
  expect(after).toEqual(before);
}, 60_000);

test('--dry-run --ignore-prerequisites on a ticket with an open prerequisite exits 0 and prints the roster', async () => {
  const { code, stdout, stderr } = await dryIn(['FAKE-1', '--dry-run', '--ignore-prerequisites'], waitOnFake2);
  expect({ code, stdout, stderr }).toEqual({ code: EXIT_OK, stdout: ROSTER, stderr: '' });
}, 60_000);

test('--dry-run on a ticket with an open prerequisite exits 0 when its workflow declares ignorePrerequisites', async () => {
  const { code, stderr } = await dryIn(['FAKE-1', '--dry-run'], (repo) => {
    waitOnFake2(repo);
    edit(
      join(repo.dir, '.sail'),
      'workflows/ticket-to-pr/workflow.ts',
      'intake: ticket,',
      'intake: ticket, ignorePrerequisites: true,',
    );
  });
  expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
});

test('--dry-run on a ticket whose prerequisite is Canceled exits 0', async () => {
  const { code, stderr } = await dryIn(['FAKE-1', '--dry-run'], (repo) =>
    patchTicket(join(repo.dir, '.sail'), 'FAKE-1', { prerequisites: ['FAKE-4'] }),
  );
  expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
}, 60_000);

test("rosterSource reads the ticket key or the pull request's number from the first line rosterText prints", async () => {
  const header = (source: object) =>
    ({
      workflow: { name: 'review', version: '1' },
      source,
      adapters: {},
      intake: { name: 'pr', origin: 'builtin' },
      stages: {},
    }) as unknown as RunHeader;
  const ticket = rosterText(
    header({ kind: 'ticket', ticketKey: 'ADW-7', via: 'cli', forced: [] }),
    { title: 'Fix it', state: { name: 'Todo' } },
    'sail/ADW-7-fix-it',
  );
  const pr = rosterText(
    header({ kind: 'pr', number: 12, headSha: 'a'.repeat(40), via: 'cli', forced: [] }),
    { title: 'Fix it', state: 'open' },
    'fix-it',
  );
  expect([rosterSource(ticket), rosterSource(pr), rosterSource(ROSTER), rosterSource('nothing here\n')]).toEqual([
    'ADW-7',
    '#12',
    'FAKE-1',
    undefined,
  ]);
});

test('rosterText prints one tools line for an agent stage with no commands, its listed tools last, and none for a script', () => {
  const header = {
    workflow: { name: 'review', version: '1' },
    source: { kind: 'ticket', ticketKey: 'ADW-7', via: 'cli', forced: [] },
    adapters: {},
    intake: { name: 'ticket', origin: 'builtin' },
    stages: {
      read: {
        kind: 'agent',
        origin: 'builtin',
        permissions: { read: ['**'], write: ['$STAGE_OUT/**'], commands: [], tools: ['WebFetch'] },
      },
      run: { kind: 'script', origin: 'builtin', permissions: { read: ['**'], write: [], commands: ['bun *'] } },
    },
  } as unknown as RunHeader;
  const lines = rosterText(header, { title: 'Fix it', state: { name: 'Todo' } }, 'b').split('\n');
  const read = lines.slice(lines.indexOf('stage read  agent  builtin'));
  expect(read.slice(0, 5)).toEqual([
    'stage read  agent  builtin',
    '  read      **',
    '  write     $STAGE_OUT/**',
    '  tools     read, write, edit, WebFetch',
    'stage run  script  builtin',
  ]);
  expect(lines.filter((line) => line.includes('tools '))).toHaveLength(1);
});

test('--dry-run prints the settings the run would record, after the budget line, and prints none for a workflow without', async () => {
  const withIt = await dryIn(['FAKE-1', '--dry-run'], (repo) => withSettings(join(repo.dir, '.sail')));
  expect(withIt.code).toBe(EXIT_OK);
  const lines = withIt.stdout.split('\n');
  expect(lines.indexOf('  settings  {"threshold":0.7}')).toBe(
    lines.findIndex((line) => line.startsWith('  budget')) + 1,
  );
  expect(withIt.after).toEqual(withIt.before);
  const without = await dryIn(['FAKE-1', '--dry-run']);
  expect(without.stdout).toBe(ROSTER);
}, 60_000);

test('--dry-run prints the memory a stage names, and under no other', async () => {
  const { code, stdout } = await dryIn(['FAKE-1', '--dry-run'], (repo) => {
    edit(
      join(repo.dir, '.sail'),
      'workflows/ticket-to-pr/stages/spec/stage.ts',
      "model: 'deep',",
      "model: 'deep', memory: 'review',",
    );
  });
  expect(code).toBe(EXIT_OK);
  expect(stdout.split('\n').filter((line) => line.includes('memory '))).toEqual(['  memory    review']);
}, 60_000);
