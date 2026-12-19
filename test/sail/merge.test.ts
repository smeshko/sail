// sail's own review merge stage, run as a script on the fake code host: a failed check rerun once, a red check handed
// back with its log, the last try failing with a comment and the label off, a rejected merge handed back as a base
// retry, a merge that lands after a retry saying what it took, a host lagging behind the push read again, and a head
// that conflicts with its base handed back before any check is read.
import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OWN_PACKAGE, writeOwnSail } from '../helpers/own-sail';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '..', '..');
const HEAD = 'c'.repeat(40);

interface Merged {
  merged: boolean;
  sha: string | null;
  reason: string;
  retry: 'checks' | 'base' | null;
  failed: { name: string; url: string | null; log: string }[];
  rerun: string[];
}

/** Seeds pull request #7 at HEAD with `checks` and `merges` scripted, in `repo`'s copy of `.sail/`, and `extra`. */
function seedPullRequest(repo: TempRepo, checks: object[], merges: string[] = ['merged'], extra: object = {}): void {
  const prs = join(repo.dir, '.sail', 'fake', 'prs.json');
  const world = JSON.parse(readFileSync(prs, 'utf8'));
  Object.assign(world.pullRequests[0], { headSha: HEAD, checks, merges, ...extra });
  writeFileSync(prs, JSON.stringify(world));
}

/** Commits on a branch off `repo`'s HEAD: `parent`, then `head` on it, and `base` beside them, all changing one file. */
function commitHistory(repo: TempRepo): { parent: string; head: string; base: string } {
  const commit = (text: string): string => {
    writeFileSync(join(repo.dir, 'shared.txt'), text);
    repo.git('add', 'shared.txt');
    repo.git('commit', '-q', '-m', text);
    return repo.git('rev-parse', 'HEAD').trim();
  };
  const start = repo.git('rev-parse', 'HEAD').trim();
  const parent = commit('parent\n');
  const head = commit('head\n');
  repo.git('checkout', '-q', '--detach', start);
  const base = commit('base\n');
  repo.git('checkout', '-q', head);
  return { parent, head, base };
}

/** `sail port codehost …` in `repo`: its last stdout line, parsed. */
function port(repo: TempRepo, ...args: string[]): { labels: string[]; comments: { body: string }[] } {
  const child = Bun.spawnSync([join(ROOT, 'bin', 'sail'), 'port', 'codehost', ...args], {
    cwd: repo.dir,
    env: { ...repo.env, SAIL_BUN: process.execPath },
  });
  return JSON.parse(child.stdout.toString().trim().split('\n').at(-1) ?? 'null');
}

/** Runs the merge stage's run.sh in `repo`: its exit code, stderr, and its last stdout line parsed. */
function runMerge(
  repo: TempRepo,
  options: { lastTry?: boolean; landing?: string[]; blocked?: string; head?: string } = {},
): { code: number; stderr: string; output: Merged; out: string } {
  const stageDir = join(OWN_PACKAGE, 'stages', 'merge');
  const out = join(repo.home, `stage-out-${Date.now()}`);
  mkdirSync(out);
  const inputs: Record<string, string> = {
    INPUT_PR: JSON.stringify({ number: 7, url: 'fake://codehost/sail/pull/7' }),
    INPUT_HEADSHA: options.head ?? HEAD,
    INPUT_LABEL: 'factory',
    INPUT_LASTTRY: JSON.stringify(options.lastTry ?? false),
    INPUT_LANDING: JSON.stringify(options.landing ?? []),
    ...(options.blocked === undefined ? {} : { INPUT_BLOCKED: options.blocked }),
  };
  const env: Record<string, string> = {};
  for (const [name, text] of Object.entries(inputs)) {
    env[name] = join(out, `${name}.in`);
    writeFileSync(env[name], text);
  }
  const child = Bun.spawnSync([join(stageDir, 'run.sh')], {
    cwd: repo.dir,
    env: {
      ...repo.env,
      ...env,
      PATH: `${join(ROOT, 'bin')}:${repo.env.PATH ?? ''}`,
      SAIL_BUN: process.execPath,
      SAIL_CONFIG: join(repo.dir, '.sail', 'project.yaml'),
      SAIL_PACKAGE: OWN_PACKAGE,
      STAGE_OUT: out,
    },
  });
  const lines = child.stdout.toString().trim().split('\n');
  return {
    code: child.exitCode ?? -1,
    stderr: child.stderr.toString(),
    output: JSON.parse(lines.at(-1) ?? 'null'),
    out,
  };
}

test('a check that fails once and passes on its rerun is merged, and the comment says it was rerun', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    seedPullRequest(repo, [{ name: 'verify', statuses: ['failed', 'passed'] }]);
    const { code, output } = runMerge(repo);
    expect(code).toBe(0);
    expect(output).toMatchObject({ merged: true, retry: null, rerun: ['verify'] });
    const pr = port(repo, 'get-pull-request', '7');
    expect(pr.comments.map((each) => each.body)).toEqual([
      '## sail review\n\nMerged after the review:\n\n- reran verify once\n',
    ]);
    expect(pr.labels).toContain('factory');
  });
}, 60_000);

test('a check still red after its rerun is handed back as a checks retry with its log, the label kept and nothing commented', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    seedPullRequest(repo, [
      { name: 'verify', statuses: ['failed'], log: '(fail) sail show prints a zero total\n 1 fail' },
      { name: 'lint', statuses: ['passed'] },
    ]);
    const { code, output } = runMerge(repo);
    expect(code).toBe(0);
    expect(output).toMatchObject({ merged: false, retry: 'checks', rerun: ['verify'] });
    const tail = '(fail) sail show prints a zero total\n 1 fail';
    expect(output.failed).toEqual([
      {
        name: 'verify',
        url: null,
        log: `Failing tests:\n(file unknown): sail show prints a zero total\n\n1 failing test:\n\n(fail) sail show prints a zero total\n\nThe first ones, with their errors:\n\n\n(fail) sail show prints a zero total\n\n 1 fail\n\nThe log's tail:\n${tail}`,
      },
    ]);
    const pr = port(repo, 'get-pull-request', '7');
    expect([pr.comments, pr.labels.includes('factory')]).toEqual([[], true]);
  });
}, 60_000);

/** The coverage table Bun printed in a recorded CI log, with `jev-first.mjs` under 80% of lines. */
function coverageTable(): string[] {
  const rule = '-------------------------------------------------|---------|---------|-------------------';
  return [
    rule,
    'File                                             | % Funcs | % Lines | Uncovered Line #s',
    rule,
    'All files                                        |   99.26 |   99.06 |',
    ' packages/sail-workflows/lib/gate-lock.mjs                         |  100.00 |   88.89 | 56-57,71,79-82,115',
    ' packages/sail-workflows/lib/jev-first.mjs                         |   93.33 |   70.33 | 74-100',
    rule,
  ];
}

const SECTION =
  'Files under the 80% line threshold (bunfig.toml), which fails `verify` though every test passes:\npackages/sail-workflows/lib/jev-first.mjs: 70.33% of lines, uncovered 74-100';

function writeBunfig(repo: TempRepo): void {
  writeFileSync(join(repo.dir, 'bunfig.toml'), '[test]\ncoverageThreshold = { lines = 0.8, functions = 0 }\n');
}

/** A recorded CI log of a red `verify`: Actions' timestamps on every line, Bun's banner unless `banner` is false, ANSI colour on every line when `colour`, one failing test, then 25 000 characters of passing tests. */
function ciLog(banner = true, colour = false, coverage = false, failing = true): string {
  const paint = (line: string) => (colour ? `\u001b[0m\u001b[31m${line}\u001b[0m` : line);
  const stamp = (line: string) => `2026-11-04T21:00:00.1234567Z ${paint(line)}`;
  const filler = Array.from({ length: 500 }, (_, at) => `(pass) later test ${at} ${'x'.repeat(40)} [1.00ms]`);
  return [
    ...(banner ? ['bun test v1.4.2 (744846f84) 10x PARALLEL'] : []),
    ...(failing
      ? [
          'test/file-follow-ups-run.test.ts:',
          'error: expect(received).toEqual(expected)',
          '  Expected: 2',
          '  Received: 3',
          '      at <anonymous> (/home/runner/work/sail/test/file-follow-ups-run.test.ts:41:18)',
          '(fail) file-follow-ups files each follow-up once [4.20ms]',
        ]
      : []),
    ...(coverage ? coverageTable() : []),
    ...filler,
    ` ${failing ? 1 : 0} fail`,
    ' 500 pass',
    'Ran 501 tests across 1 file.',
  ]
    .map(stamp)
    .join('\n');
}

test('a red check whose failing assertion sits before the 20 000-character cut is handed back led by the Bun version, the test, its file and the assertion, and its whole log is saved', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    const log = ciLog();
    expect(log.length).toBeGreaterThan(25_000);
    seedPullRequest(repo, [{ name: 'CI / verify', statuses: ['failed'], log }]);
    const { output, out } = runMerge(repo);
    const handed = output.failed[0]?.log ?? '';
    expect(
      handed.startsWith(
        'CI ran Bun 1.4.2 (from the log).\n\nFailing tests:\ntest/file-follow-ups-run.test.ts: file-follow-ups files each follow-up once\n',
      ),
    ).toBe(true);
    expect(handed).toContain('  Expected: 2\n');
    expect(handed).toContain('  Received: 3');
    expect(handed.endsWith(log.slice(-20_000))).toBe(true);
    expect(readFileSync(join(out, 'check-logs', 'CI-verify.log'), 'utf8')).toBe(log);
  });
}, 60_000);

test('a red check whose CI log is coloured is handed back with the same test, file and assertion as a plain one', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    seedPullRequest(repo, [{ name: 'verify', statuses: ['failed'], log: ciLog(true, true) }]);
    const { output } = runMerge(repo);
    const handed = output.failed[0]?.log ?? '';
    expect(
      handed.startsWith(
        'CI ran Bun 1.4.2 (from the log).\n\nFailing tests:\ntest/file-follow-ups-run.test.ts: file-follow-ups files each follow-up once\n',
      ),
    ).toBe(true);
    expect(handed).toContain('\n  Expected: 2\n');
  });
}, 60_000);

test('without a bun test banner in the log, the Bun version is the pin in .github/workflows/verify.yml', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    mkdirSync(join(repo.dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(
      join(repo.dir, '.github', 'workflows', 'verify.yml'),
      'steps:\n  - with:\n      bun-version: 1.4.2\n',
    );
    seedPullRequest(repo, [{ name: 'verify', statuses: ['failed'], log: ciLog(false) }]);
    const { output } = runMerge(repo);
    expect(output.failed[0]?.log.startsWith('CI ran Bun 1.4.2 (the verify.yml pin).\n\nFailing tests:\n')).toBe(true);
  });
}, 60_000);

test('a failed check whose log has no (fail) line is handed back with the port tail unchanged', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    const log = `${'noise\n'.repeat(5000)}src/a.ts(3,1): error TS2322: Type 'string' is not assignable to type 'number'.\n`;
    seedPullRequest(repo, [{ name: 'verify', statuses: ['failed'], log }]);
    const { output } = runMerge(repo);
    expect(output.failed[0]?.log).toBe(log.slice(-20_000));
  });
}, 60_000);

test('a red check with no log to read is handed back saying so', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    seedPullRequest(repo, [{ name: 'verify', statuses: ['failed'] }]);
    const { output } = runMerge(repo);
    expect(output.retry).toBe('checks');
    expect(output.failed[0]?.log).toStartWith('no log: ');
  });
}, 60_000);

test('on the last try a red check comments what the review took, swaps the label for needs-human and exits 1', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    seedPullRequest(repo, [{ name: 'verify', statuses: ['failed'], log: 'boom' }]);
    const { code, output } = runMerge(repo, { lastTry: true, landing: ['merged the base in'] });
    expect(code).toBe(1);
    expect(output).toMatchObject({ merged: false, retry: null, reason: 'checks failed: verify' });
    const pr = port(repo, 'get-pull-request', '7');
    expect(pr.labels).not.toContain('factory');
    expect(pr.labels).toContain('needs-human');
    expect(pr.comments.map((each) => each.body)).toEqual([
      '## sail review\n\nNot merged: checks failed: verify\n\nBefore that, the review:\n\n- merged the base in\n- reran verify once\n\nThe `factory` label is off and `needs-human` is on: this pull request needs a human.\n',
    ]);
  });
}, 60_000);

test('a merge the host rejects is handed back as a base retry', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    seedPullRequest(repo, [{ name: 'verify', statuses: ['passed'] }], ['rejected']);
    const { code, output } = runMerge(repo);
    expect(code).toBe(0);
    expect(output).toMatchObject({ merged: false, retry: 'base', rerun: [] });
    expect(output.reason).toStartWith('the host rejected the merge: ');
  });
}, 60_000);

test('a merge after a landing pass comments what it took', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    seedPullRequest(repo, [{ name: 'verify', statuses: ['passed'] }]);
    const { code, output } = runMerge(repo, {
      landing: ['fixed the failed checks verify in 1 commit'],
    });
    expect([code, output.merged]).toEqual([0, true]);
    expect(port(repo, 'get-pull-request', '7').comments.map((each) => each.body)).toEqual([
      '## sail review\n\nMerged after the review:\n\n- fixed the failed checks verify in 1 commit\n',
    ]);
  });
}, 60_000);

test('a blocked merge reads no check, comments the reason, takes the label off and exits 1', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    seedPullRequest(repo, [{ name: 'verify', statuses: ['passed'] }]);
    const { code, output, stderr } = runMerge(repo, { blocked: 'validation failed after the fix' });
    expect(code).toBe(1);
    expect(stderr).not.toContain('checks:');
    expect(output).toMatchObject({ merged: false, reason: 'validation failed after the fix' });
    expect(port(repo, 'get-pull-request', '7').labels).not.toContain('factory');
  });
}, 60_000);

test('a host still showing the parent of the pushed head is read again until it catches up, then the merge goes ahead', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    const { parent, head } = commitHistory(repo);
    seedPullRequest(repo, [{ name: 'verify', statuses: ['passed'] }], ['merged'], {
      headSha: head,
      heads: [parent, parent, head],
    });
    const { code, output, stderr } = runMerge(repo, { head });
    expect([code, output.merged]).toEqual([0, true]);
    const lag = `the host still shows ${parent.slice(0, 7)}, behind the pushed ${head.slice(0, 7)}: reading again`;
    expect(stderr.split('\n').filter((line) => line === lag)).toHaveLength(2);
  });
}, 60_000);

test('a host that never catches up with the push fails saying so, and the label comes off', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    const { parent, head } = commitHistory(repo);
    seedPullRequest(repo, [{ name: 'verify', statuses: ['passed'] }], ['merged'], { headSha: head, heads: [parent] });
    const { code, output } = runMerge(repo, { head });
    expect(code).toBe(1);
    expect(output.reason).toBe(
      `the host still shows ${parent.slice(0, 7)} as its head, not the pushed ${head.slice(0, 7)}`,
    );
    expect(port(repo, 'get-pull-request', '7').labels).toContain('needs-human');
  });
}, 60_000);

test('a head the pushed one does not descend from has moved, and fails at once', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    const { head, base } = commitHistory(repo);
    seedPullRequest(repo, [{ name: 'verify', statuses: ['passed'] }], ['merged'], { headSha: head, heads: [base] });
    const { code, output, stderr } = runMerge(repo, { head });
    expect(code).toBe(1);
    expect(output.reason).toBe(`its head moved to ${base.slice(0, 7)} during the review`);
    expect(stderr).not.toContain('reading again');
  });
}, 60_000);

test('a head that conflicts with its base is handed back as a base retry before any check is read', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    const { head, base } = commitHistory(repo);
    seedPullRequest(repo, [{ name: 'verify', statuses: ['pending'] }], ['merged'], { headSha: head, baseSha: base });
    const { code, output, stderr } = runMerge(repo, { head });
    expect(code).toBe(0);
    expect(output).toMatchObject({ merged: false, retry: 'base', reason: 'it conflicts with its base in shared.txt' });
    expect(stderr).not.toContain('checks:');
  });
}, 60_000);

test('a base that merges cleanly is no retry: with no checks registered the merge goes ahead', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    const { parent, head } = commitHistory(repo);
    seedPullRequest(repo, [], ['merged'], { headSha: head, baseSha: parent });
    const { code, output } = runMerge(repo, { head });
    expect([code, output.merged]).toEqual([0, true]);
  });
}, 60_000);

test('a red check with a failing test and a file under the threshold lists the file after the test and before the tail', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    writeBunfig(repo);
    seedPullRequest(repo, [{ name: 'verify', statuses: ['failed'], log: ciLog(true, false, true) }]);
    const { output } = runMerge(repo);
    const handed: string = output.failed[0]?.log ?? '';
    expect(
      handed.startsWith(
        'CI ran Bun 1.4.2 (from the log).\n\nFailing tests:\ntest/file-follow-ups-run.test.ts: file-follow-ups files each follow-up once\n',
      ),
    ).toBe(true);
    expect(handed).toContain(SECTION);
    expect(handed.indexOf(SECTION)).toBeGreaterThan(handed.indexOf('Failing tests:'));
    expect(handed.indexOf(SECTION)).toBeLessThan(handed.indexOf("The log's tail:"));
    const section = handed.slice(handed.indexOf(SECTION), handed.indexOf("The log's tail:"));
    expect(section).not.toContain('gate-lock.mjs');
    expect(section).not.toContain('All files');
  });
}, 60_000);

test('a red check where only coverage fails leads with the Bun version and the file under the threshold', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    writeBunfig(repo);
    const log = ciLog(true, false, true, false);
    seedPullRequest(repo, [{ name: 'verify', statuses: ['failed'], log }]);
    const { output } = runMerge(repo);
    expect(output.failed[0]?.log).toBe(
      `CI ran Bun 1.4.2 (from the log).\n\n${SECTION}\n\nThe log's tail:\n${log.slice(-20_000)}`,
    );
  });
}, 60_000);

test('without a bunfig.toml a log where only coverage fails is handed back as the bare tail', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    const log = ciLog(true, false, true, false);
    seedPullRequest(repo, [{ name: 'verify', statuses: ['failed'], log }]);
    const { output } = runMerge(repo);
    expect(output.failed[0]?.log).toBe(log.slice(-20_000));
  });
}, 60_000);
