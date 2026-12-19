// The workflow package in a repository that is not sail (ADW-699, ADW-700): test/fixtures/app-repo/ holds only factory,
// groom and review, each a thin call of the package's builder with the repository's label suffix (`app`), gate command
// (`sh scripts/test.sh`), conventions file (`CLAUDE.md`), base branch (`main`), test commands (`npm test`), denied
// commands (its deploy script) and no tracker. `sail check` passes there, each workflow runs on the fakes to `completed`, and nothing a run sent an agent or
// posted names sail's own gate, tracker, base branch or paths.
import { expect, test } from 'bun:test';
import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { decideCommand } from '../src/engine/permissions/commands';
import { readStatus } from '../src/engine/run-dir';
import { readEvents } from '../src/events/consumers/ndjson';
import type { Permissions } from '../src/sdk/steps';
import { fakeTicket, onlyRun, ownPackageCopy } from './helpers/own-sail';
import { makeLayout } from './helpers/permissions';
import { runCaptured } from './helpers/run-captured';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

const FIXTURE = join(import.meta.dir, 'fixtures', 'app-repo');

/** What no prompt or message of a repository that is not sail may hold: sail's gate, tracker, base branch and paths. */
const SAIL_ONLY = [
  'bun run',
  'staging',
  'ADW-',
  '.sail/lib',
  '.sail/product-vision.md',
  'packages/sail-workflows',
  'scripts/affected-tests',
  'test/fixtures',
  'withTempRepo',
  'AGENTS.md',
  'CONTEXT.md',
  'src/',
  'needs-human`',
];

/** The fixture in `repo`, its config naming the process's one copy of the workflow package, committed. */
function writeAppRepo(repo: TempRepo): string {
  cpSync(FIXTURE, repo.dir, { recursive: true });
  const config = join(repo.dir, '.sail', 'project.yaml');
  writeFileSync(
    config,
    readFileSync(config, 'utf8').replace(/^(workflowPackage: \{ path: )[^,]+/m, `$1${ownPackageCopy()}`),
  );
  repo.git('add', '.');
  repo.git('commit', '-q', '-m', 'the app');
  return join(repo.dir, '.sail');
}

/** Every prompt.md of the run in `dir`, by its path under the run. */
function prompts(dir: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const path of new Bun.Glob('*/call-*/prompt.md').scanSync({ cwd: dir })) {
    found[path] = readFileSync(join(dir, path), 'utf8');
  }
  return found;
}

/** What the run told people: its end message, and every comment, body and title the fakes hold after it. */
function messages(repoDir: string, dir: string): string {
  const fake = join(repoDir, '.sail-runs', 'fake');
  const state = existsSync(fake)
    ? readdirSync(fake)
        .filter((name) => name.endsWith('.json'))
        .map((name) => readFileSync(join(fake, name), 'utf8'))
    : [];
  const end = readEvents(dir).filter((event) => event.type === 'run:end');
  return [...state, JSON.stringify(end)].join('\n');
}

/** The permissions the run's call `key` (`implement#1`) ran under, as its `stage:start` recorded them. */
function permissionsOf(dir: string, key: string): Permissions {
  const [stage, call] = key.split('#');
  const start = readEvents(dir).find(
    (event) => event.type === 'stage:start' && event.stage === stage && event.call === Number(call),
  );
  return (start as { permissions: Permissions } | undefined)?.permissions ?? { read: [], write: [], commands: [] };
}

/** Each command of `commands` the permissions allow, beside the reason each other one is denied. */
function verdicts(permissions: Permissions, commands: readonly string[]): Record<string, string> {
  const layout = makeLayout();
  try {
    return Object.fromEntries(
      commands.map((command) => {
        const decision = decideCommand(command, permissions, layout.ctx);
        return [command, decision.allow ? 'allow' : decision.reason];
      }),
    );
  } finally {
    layout.remove();
  }
}

/** Each SAIL_ONLY string `text` holds. */
const sailOnly = (text: string) => SAIL_ONLY.filter((each) => text.includes(each));

/** Runs `args` in `repo` and checks the run completed with nothing of sail's own in its prompts or messages. */
async function runClean(repo: TempRepo, args: string[]): Promise<{ dir: string; keys: string[] }> {
  const { code, stderr } = await runCaptured(args, repo.dir, { env: repo.env });
  expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
  const dir = onlyRun(repo.dir);
  expect(readStatus(dir)).toEqual({ status: 'completed' });
  const sent = prompts(dir);
  expect(Object.keys(sent).length).toBeGreaterThan(0);
  const leaks = Object.entries(sent).flatMap(([path, text]) => sailOnly(text).map((each) => `${path}: ${each}`));
  expect(leaks).toEqual([]);
  expect(sailOnly(messages(repo.dir, dir))).toEqual([]);
  return { dir, keys: readJournal(dir).entries.map((entry) => entry.key) };
}

test("sail check passes in a repository holding three of the package's workflows, naming no folder it left out", async () => {
  await withTempRepo(async (repo) => {
    writeAppRepo(repo);
    const { code, stdout, stderr } = await runCaptured(['check'], repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(stdout).toContain('.sail/ checked: 3 workflows');
    expect(stdout + stderr).not.toContain('holds no workflow.ts');
  });
}, 120_000);

test('groom plans FAKE-2 and labels it with the suffixed labels, its prompts naming CLAUDE.md and no sail path', async () => {
  await withTempRepo(async (repo) => {
    writeAppRepo(repo);
    const { dir, keys } = await runClean(repo, ['FAKE-2', '--workflow', 'groom']);
    expect(keys).toContain('plan#1');
    expect(fakeTicket(repo.dir, 'FAKE-2').labels.sort()).toEqual(['factory-app', 'planned-app']);
    const plan = Object.entries(prompts(dir)).find(([path]) => path.endsWith('-plan/call-1/prompt.md'))?.[1] ?? '';
    expect(plan).toContain('## Repository conventions: CLAUDE.md');
    expect(plan).toContain('`sh scripts/test.sh` after the last task');
    expect(plan).toContain('Write the Demonstration section as `Surface: none`');
  });
}, 120_000);

test("the factory implements FAKE-1, validates with the repository's gate alone and opens its pull request into main, labelled factory-app", async () => {
  await withTempRepo(async (repo) => {
    writeAppRepo(repo);
    repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const { dir, keys } = await runClean(repo, ['FAKE-1', '--workflow', 'factory']);
    expect(keys).toContain('open#1');
    const validated = readJournal(dir).entries.find((entry) => entry.key === 'validate#1');
    expect(validated?.output).toMatchObject({ ok: true, verify: { ok: true, exitCode: 0 } });
    expect((validated?.output as { verify: { tail: string } } | undefined)?.verify.tail).toContain(
      'app tests: 1 pass, 0 fail',
    );
    const implement = Object.entries(prompts(dir)).find(([path]) => path.endsWith('-implement/call-1/prompt.md'));
    expect(implement?.[1]).toContain('the whole suite or `sh scripts/test.sh`');
    expect(implement?.[1]).toContain('run `git log --oneline origin/main..HEAD`');
    expect(implement?.[1]).toContain('for its pull request into `main`');
    const prs = JSON.parse(readFileSync(join(repo.dir, '.sail-runs', 'fake', 'prs.json'), 'utf8'));
    expect(prs.pullRequests.at(-1)).toMatchObject({ base: 'main', labels: ['factory-app'] });
  });
}, 120_000);

test("groom labels FAKE-2 from the repository's label groups, holds back a label outside them, and its decide prompt lists them", async () => {
  await withTempRepo(async (repo) => {
    const sail = writeAppRepo(repo);
    const tickets = join(sail, 'fake', 'tickets.json');
    writeFileSync(
      tickets,
      readFileSync(tickets, 'utf8').replace('"labels": ["groom-app"]', '"labels": ["groom-app", "feature", "api"]'),
    );
    const harness = join(sail, 'fake', 'harness.json');
    const answers = JSON.parse(readFileSync(harness, 'utf8'));
    answers.decide[0].output.actions = [
      { kind: 'labels', set: { type: 'bug', platform: 'core' } },
      { kind: 'labels', set: { type: 'bug', platform: 'web' } },
    ];
    writeFileSync(harness, `${JSON.stringify(answers, null, 2)}\n`);
    repo.git('commit', '-qam', 'FAKE-2 carries labels, and decide sets them');
    const { dir } = await runClean(repo, ['FAKE-2', '--workflow', 'groom']);
    expect(fakeTicket(repo.dir, 'FAKE-2').labels.sort()).toEqual(['bug', 'factory-app', 'planned-app', 'web']);
    const comment = fakeTicket(repo.dir, 'FAKE-2').comments.at(-1)?.body ?? '';
    expect(comment).toContain('- applied: labels bug, web');
    expect(comment).toContain('- reported, not marked: labels (core is not a platform label)');
    const decide = Object.entries(prompts(dir)).find(([path]) => path.endsWith('-decide/call-1/prompt.md'))?.[1] ?? '';
    expect(decide).toContain('exactly one type (one of: `feature` `bug`)');
    expect(decide).toContain('exactly one platform\n(one of: `web` `api`)');
    expect(decide).not.toContain('`dashboard`');
  });
}, 120_000);

test("the factory's agents may run the repository's test commands, and npm's other commands, npx, the cloud CLIs and the repository's denied commands stay denied", async () => {
  await withTempRepo(async (repo) => {
    writeAppRepo(repo);
    repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const { dir, keys } = await runClean(repo, ['FAKE-1', '--workflow', 'factory']);
    expect(keys).toContain('check-tasks#1');
    const denied = (command: string) => `\`${command}\` is among the step's denied commands`;
    const commands = [
      'npm test',
      'npm test -- tests/total.test.js',
      'npm run test tests/total.test.js',
      'npm install left-pad',
      'npm publish',
      'npm run test-publish',
      'npx vitest run',
      'git push origin HEAD',
      'firebase deploy --only functions',
      'gcloud run deploy',
      './scripts/deploy.sh --prod',
      'git status',
    ];
    const want = {
      'npm test': 'allow',
      'npm test -- tests/total.test.js': 'allow',
      'npm run test tests/total.test.js': 'allow',
      'npm install left-pad': denied('npm install left-pad'),
      'npm publish': denied('npm publish'),
      'npm run test-publish': denied('npm run test-publish'),
      'npx vitest run': denied('npx vitest run'),
      'git push origin HEAD': denied('git push origin HEAD'),
      'firebase deploy --only functions': denied('firebase deploy --only functions'),
      'gcloud run deploy': denied('gcloud run deploy'),
      './scripts/deploy.sh --prod': denied('./scripts/deploy.sh --prod'),
      'git status': 'allow',
    };
    // implement runs under the builder profile, check-tasks under the read-only one: both allow the test commands.
    expect(verdicts(permissionsOf(dir, 'implement#1'), commands)).toEqual(want);
    expect(verdicts(permissionsOf(dir, 'check-tasks#1'), commands)).toEqual(want);
  });
}, 120_000);

test('review reviews and merges #7 with no demonstration, its validation the gate command and its prompts the repository', async () => {
  await withTempRepo(async (repo) => {
    const sail = writeAppRepo(repo);
    const base = repo.git('rev-parse', 'HEAD').trim();
    writeFileSync(join(repo.dir, 'notes.txt'), 'a change\n');
    repo.git('add', 'notes.txt');
    repo.git('commit', '-q', '-m', 'feat(app): total the costs (FAKE-1)');
    const head = repo.git('rev-parse', 'HEAD').trim();
    const prs = join(sail, 'fake', 'prs.json');
    writeFileSync(prs, readFileSync(prs, 'utf8').replaceAll('HEAD_SHA', head).replaceAll('BASE_SHA', base));
    repo.git('add', prs);
    repo.git('commit', '-q', '-m', 'seed the pull request');
    const { dir, keys } = await runClean(repo, ['#7', '--workflow', 'review']);
    expect(keys).toContain('judge#1');
    expect(keys).toContain('merge#1');
    expect(keys.some((key) => key.startsWith('demonstrate'))).toBe(false);
    const conventions = Object.entries(prompts(dir)).find(([path]) =>
      path.endsWith('-review-conventions/call-1/prompt.md'),
    );
    expect(conventions?.[1]).toContain('does the change follow `CLAUDE.md`');
    const judge = Object.entries(prompts(dir)).find(([path]) => path.endsWith('-judge/call-1/prompt.md'));
    expect(judge?.[1]).toContain('request merges into `main` on its own');
    expect(readEvents(dir).some((event) => event.type === 'codehost:merged')).toBe(true);
  });
}, 120_000);

test('review with merge: false reviews #7, swaps factory-app for reviewed-app, and merges nothing', async () => {
  await withTempRepo(async (repo) => {
    const sail = writeAppRepo(repo);
    const review = join(sail, 'workflows', 'review', 'workflow.ts');
    writeFileSync(review, readFileSync(review, 'utf8').replace("base: 'main',", "base: 'main',\n  merge: false,"));
    const base = repo.git('rev-parse', 'HEAD').trim();
    writeFileSync(join(repo.dir, 'notes.txt'), 'a change\n');
    repo.git('add', 'notes.txt', review);
    repo.git('commit', '-q', '-m', 'feat(app): total the costs (FAKE-1)');
    const head = repo.git('rev-parse', 'HEAD').trim();
    const prs = join(sail, 'fake', 'prs.json');
    writeFileSync(prs, readFileSync(prs, 'utf8').replaceAll('HEAD_SHA', head).replaceAll('BASE_SHA', base));
    repo.git('add', prs);
    repo.git('commit', '-q', '-m', 'seed the pull request');
    const { dir, keys } = await runClean(repo, ['#7', '--workflow', 'review']);
    expect(keys).toContain('judge#1');
    expect(keys).toContain('reviewed#1');
    expect(keys.filter((key) => key.startsWith('merge') || key.startsWith('gate-files'))).toEqual([]);
    expect(readEvents(dir).some((event) => event.type === 'codehost:merged')).toBe(false);
    const state = JSON.parse(readFileSync(join(repo.dir, '.sail-runs', 'fake', 'prs.json'), 'utf8'));
    const pr = state.pullRequests.find((each: { number: number }) => each.number === 7);
    expect({ state: pr.state, labels: pr.labels }).toEqual({ state: 'open', labels: ['reviewed-app'] });
    expect(pr.comments.at(-1).body).toContain('with nothing left open. A person merges this pull request');
  });
}, 120_000);
