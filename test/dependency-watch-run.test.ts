// sail's own `dependency-watch` workflow, end to end through the CLI on the fakes: `sail run --workflow dependency-watch`
// in a temporary repository that holds a copy of the repository's own `.sail/`. The audit reads the recorded advisories
// and lockfile in `.sail/fake/dependency-watch/`.
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_FAILED, EXIT_OK, EXIT_REFUSED } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { patchTicket, seedHarness } from './helpers/fixture';
import { OWN_PACKAGE, writeOwnSail } from './helpers/own-sail';
import { runCaptured } from './helpers/run-captured';
import { sail } from './helpers/sail-process';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

const CROSS_SPAWN = 'GHSA-ghv9-86vm-4v8m';
const MINIMATCH = 'GHSA-g3hv-75wg-m249';

/** A repository with sail's own `.sail/` on the fakes; `seed` changes the copy before it is committed. */
function watchRepo(repo: TempRepo, seed?: (sail: string) => void): string {
  const sail = writeOwnSail(repo);
  seed?.(sail);
  repo.git('add', '.sail');
  if (repo.git('status', '--porcelain').trim() !== '') repo.git('commit', '-q', '-m', 'seed');
  return sail;
}

// A process of its own: a process opens one run per `.sail/`, and some cases run twice.
const watch = (repo: TempRepo) => sail(repo.dir, repo.env, ['run', '--workflow', 'dependency-watch']);

/** The directory of the repository's one run: the only `tick-` folder, for `.sail-runs/dependency-watch/` is no run. */
function theRun(repoDir: string): string {
  const runs = join(repoDir, '.sail-runs');
  const ids = readdirSync(runs).filter((name) => name.startsWith('tick-'));
  if (ids.length !== 1) throw new Error(`expected one run in ${runs}, found ${ids.join(', ')}`);
  return join(runs, ids[0] as string);
}

const journal = (dir: string) => readJournal(dir).entries;
const keysOf = (dir: string) => journal(dir).map((entry) => entry.key);
interface AuditOutput {
  reached: boolean;
  error: string | null;
  advisories: number;
  ticketed: string[];
  fixes: { package: string; from: string[]; to: string | null }[];
}
const outputOf = (dir: string, key: string) => journal(dir).find((entry) => entry.key === key)?.output as AuditOutput;

const recorded = (sail: string, file: string, text: string) =>
  writeFileSync(join(sail, 'fake', 'dependency-watch', file), text);

test('on the committed seeds audit#1 reports two fixes with the pinned versions as from and no ticketed advisory', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    const ran = await watch(repo);
    expect(ran).toMatchObject({ code: EXIT_OK, stderr: '' });
    const audit = outputOf(theRun(repo.dir), 'audit#1');
    expect(audit).toMatchObject({ reached: true, error: null, advisories: 2, ticketed: [] });
    expect(audit.fixes.map((fix) => [fix.package, fix.from, fix.to])).toEqual([
      ['cross-spawn', ['7.0.3'], '7.1.0'],
      ['minimatch', ['9.0.5'], '11.0.1'],
    ]);
  });
}, 120_000);

test('an audit with no advisory ends completed after audit#1', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) => recorded(sail, 'audit.json', '{}'));
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dir = theRun(repo.dir);
    expect(keysOf(dir)).toEqual(['intake#1', 'audit#1']);
    expect(outputOf(dir, 'audit#1')).toMatchObject({ reached: true, advisories: 0, fixes: [] });
  });
}, 120_000);

test('a feed that is no advisory report ends completed after audit#1 with reached false', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) => recorded(sail, 'audit.json', 'error: could not reach the registry'));
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dir = theRun(repo.dir);
    expect(keysOf(dir)).toEqual(['intake#1', 'audit#1']);
    expect(outputOf(dir, 'audit#1')).toMatchObject({ reached: false, fixes: [] });
    expect(outputOf(dir, 'audit#1').error).toContain('could not reach the registry');
  });
}, 120_000);

test('an advisory a canceled ticket names is listed under ticketed and left out of the fixes', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) =>
      patchTicket(sail, 'FAKE-2', {
        state: { type: 'canceled', name: 'Canceled' },
        description: `Bump cross-spawn: ${CROSS_SPAWN}.`,
      }),
    );
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const audit = outputOf(theRun(repo.dir), 'audit#1');
    expect(audit.ticketed).toEqual([CROSS_SPAWN]);
    expect(audit.fixes.map((fix) => fix.package)).toEqual(['minimatch']);
  });
}, 120_000);

test('with both advisories ticketed the run ends completed after audit#1', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) =>
      patchTicket(sail, 'FAKE-2', { description: `cross-spawn ${CROSS_SPAWN} and minimatch ${MINIMATCH}` }),
    );
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dir = theRun(repo.dir);
    expect(keysOf(dir)).toEqual(['intake#1', 'audit#1']);
    expect(outputOf(dir, 'audit#1').ticketed.sort()).toEqual([CROSS_SPAWN, MINIMATCH].sort());
  });
}, 120_000);

test('sail check finds no problem with dependency-watch: its stages, schemas and ports type-check and name what they call', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    const checked = await runCaptured(['check'], repo.dir, { env: repo.env });
    // The other workflows' own findings (a stage that calls `sail port jev` without naming it) are not this one's.
    expect(`${checked.stdout}${checked.stderr}`).not.toContain('dependency-watch');
    expect(checked.stderr).not.toContain('type error');
  });
}, 120_000);

interface Created {
  ticketKey: string;
  title: string;
  description: string;
  labels: string[];
  state: { type: string };
}
/** The tickets the fake world holds after a run, but its seed's. */
function filedTickets(repoDir: string): Created[] {
  // The fake writes its state file with its first change: no file, no ticket made.
  if (!existsSync(join(repoDir, '.sail-runs', 'fake', 'tickets.json'))) return [];
  const world = JSON.parse(readFileSync(join(repoDir, '.sail-runs', 'fake', 'tickets.json'), 'utf8')) as {
    tickets: Created[];
  };
  return world.tickets.filter((ticket) => !['FAKE-1', 'FAKE-2'].includes(ticket.ticketKey));
}
const FULL = ['intake#1', 'audit#1', 'trial#1', 'select#1', 'reach#1', 'remember#1', 'file-fixes#1'];

test('on the committed seeds one ticket is filed for the reachable package, unstarted, labelled bug core groom', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    expect(await watch(repo)).toMatchObject({ code: EXIT_OK, stderr: '' });
    expect(keysOf(theRun(repo.dir))).toEqual(FULL);
    const filed = filedTickets(repo.dir);
    expect(filed).toHaveLength(1);
    expect(filed[0]).toMatchObject({ title: 'Update cross-spawn from 7.0.3 to 7.1.0', state: { type: 'unstarted' } });
    expect([...(filed[0]?.labels ?? [])].sort()).toEqual(['bug', 'core', 'groom']);
    expect(filed[0]?.description).toContain(CROSS_SPAWN);
    expect(filed[0]?.description).toContain('src/engine/script-env.ts imports cross-spawn');
  });
}, 120_000);

test('a second run adds no ticket and reports the filed advisory under ticketed', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    await watch(repo);
    expect((await watch(repo)).code).toBe(EXIT_OK);
    expect(filedTickets(repo.dir)).toHaveLength(1);
    const dirs = readdirSync(join(repo.dir, '.sail-runs'))
      .filter((name) => name.startsWith('tick-'))
      .sort();
    expect(dirs).toHaveLength(2);
    const second = join(repo.dir, '.sail-runs', dirs.at(-1) as string);
    expect(outputOf(second, 'audit#1').ticketed).toEqual([CROSS_SPAWN]);
  });
}, 120_000);

test('the package judged unreachable has no ticket, is listed unreachable, and its evidence stays in reach#1', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    await watch(repo);
    const dir = theRun(repo.dir);
    expect(
      filedTickets(repo.dir)
        .map((ticket) => ticket.title)
        .join('\n'),
    ).not.toContain('minimatch');
    const filed = journal(dir).find((entry) => entry.key === 'file-fixes#1')?.output as { unreachable: string[] };
    expect(filed.unreachable).toEqual(['minimatch']);
    const reach = journal(dir).find((entry) => entry.key === 'reach#1');
    const result = readFileSync(join(dir, reach?.resultPath as string), 'utf8');
    expect(result).toContain('only the glob helper in scripts/ uses it');
  });
}, 120_000);

const THREE = {
  audit: {
    alpha: [
      {
        url: 'https://github.com/advisories/GHSA-aaaa-aaaa-aaaa',
        title: 'a',
        severity: 'low',
        vulnerable_versions: '<2.0.0',
      },
    ],
    beta: [
      {
        url: 'https://github.com/advisories/GHSA-bbbb-bbbb-bbbb',
        title: 'b',
        severity: 'critical',
        vulnerable_versions: '<2.0.0',
      },
    ],
    gamma: [
      {
        url: 'https://github.com/advisories/GHSA-cccc-cccc-cccc',
        title: 'c',
        severity: 'high',
        vulnerable_versions: '<2.0.0',
      },
    ],
  },
  lock: '{"workspaces":{"":{"dependencies":{"alpha":"1.0.0","beta":"1.0.0","gamma":"1.0.0"}}},"packages":{"alpha":["alpha@1.0.0"],"beta":["beta@1.0.0"],"gamma":["gamma@1.0.0"]}}',
};
const reachableAll = {
  outcome: 'done',
  output: {
    judgments: ['alpha', 'beta', 'gamma'].map((name, at) => ({
      package: name,
      advisory: `GHSA-${'abc'[at]?.repeat(4)}-${'abc'[at]?.repeat(4)}-${'abc'[at]?.repeat(4)}`,
      reachable: true,
      traced: true,
      platform: false,
      evidence: `${name} is imported`,
    })),
  },
  messages: ['judged'],
  turns: 3,
  usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, costUsd: 0.1 },
};

test('with three reachable fixes two are filed, the worst severity first, and the next run files the third', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) => {
      recorded(sail, 'audit.json', JSON.stringify(THREE.audit));
      recorded(sail, 'lock.jsonc', THREE.lock);
      seedHarness(sail, 'reach', [reachableAll]);
    });
    expect((await watch(repo)).code).toBe(EXIT_OK);
    expect(filedTickets(repo.dir).map((ticket) => ticket.title)).toEqual([
      'Update beta from 1.0.0 to 2.0.0',
      'Update gamma from 1.0.0 to 2.0.0',
    ]);
    const first = theRun(repo.dir);
    const filed = journal(first).find((entry) => entry.key === 'file-fixes#1')?.output as { waiting: string[] };
    expect(filed.waiting).toEqual(['alpha']);
    expect((await watch(repo)).code).toBe(EXIT_OK);
    expect(filedTickets(repo.dir).map((ticket) => ticket.title)).toEqual([
      'Update beta from 1.0.0 to 2.0.0',
      'Update gamma from 1.0.0 to 2.0.0',
      'Update alpha from 1.0.0 to 2.0.0',
    ]);
  });
}, 120_000);

test('a reach that ends blocked fails the run and files no ticket', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) => seedHarness(sail, 'reach', [{ outcome: 'blocked', reason: 'node_modules is missing' }]));
    expect((await watch(repo)).code).toBe(EXIT_FAILED);
    expect(keysOf(theRun(repo.dir))).toEqual(['intake#1', 'audit#1', 'trial#1', 'select#1', 'reach#1']);
    expect(filedTickets(repo.dir)).toEqual([]);
  });
}, 120_000);

test('each filed ticket is one ticket:created event under the key file-fixes#1', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    await watch(repo);
    const events = readFileSync(join(theRun(repo.dir), 'events.ndjson'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { type: string; key?: string });
    expect(events.filter((event) => event.type === 'ticket:created').map((event) => event.key)).toEqual([
      'file-fixes#1',
    ]);
  });
}, 120_000);

test('a ticket that cannot be created is listed under failed, and a run that filed none fails', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    // The fake's tickets held by a live process: a list still reads them, a create can't change them.
    mkdirSync(join(repo.dir, '.sail-runs', 'fake'), { recursive: true });
    writeFileSync(join(repo.dir, '.sail-runs', 'fake', 'tickets.json.lock'), `${process.pid}\n`);
    expect((await watch(repo)).code).toBe(EXIT_FAILED);
    const dir = theRun(repo.dir);
    expect(keysOf(dir)).toEqual(FULL);
    expect(filedTickets(repo.dir)).toEqual([]);
    const filed = journal(dir).find((entry) => entry.key === 'file-fixes#1')?.output as {
      filed: unknown[];
      failed: { package: string; error: string }[];
    };
    expect(filed.filed).toEqual([]);
    expect(filed.failed.map((each) => each.package)).toEqual(['cross-spawn']);
    expect(filed.failed[0]?.error).toContain('tickets.json.lock');
    const run = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as { stopReason?: string };
    expect(run.stopReason).toBe('workflow_failed');
  });
}, 120_000);

test('file-fixes run again on the same fixes, as a later try is, lists the tickets again and files nothing twice', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    expect((await watch(repo)).code).toBe(EXIT_OK);
    expect(filedTickets(repo.dir)).toHaveLength(1);
    const call = join(theRun(repo.dir), '06-file-fixes', 'call-1');
    const stage = join(repo.dir, '.sail', 'workflows', 'dependency-watch', 'stages', '06-file-fixes', 'file-fixes.mjs');
    const tmp = join(repo.dir, '.sail-runs', 'again-tmp');
    mkdirSync(tmp, { recursive: true });
    const again = Bun.spawnSync([process.execPath, stage], {
      cwd: repo.dir,
      env: {
        ...repo.env,
        PATH: `${join(import.meta.dir, '..', 'bin')}:${repo.env.PATH}`,
        SAIL_CONFIG: join(repo.dir, '.sail', 'project.yaml'),
        SAIL_PACKAGE: OWN_PACKAGE,
        INPUT_FIXES: join(call, 'in', 'fixes.json'),
        INPUT_REACH: join(call, 'in', 'reach.json'),
        INPUT_TRIAL: join(call, 'in', 'trial.json'),
        TMPDIR: tmp,
        RUN_ID: 'again',
      },
    });
    expect(again.exitCode).toBe(0);
    const printed = JSON.parse(again.stdout.toString().trim().split('\n').at(-1) as string);
    expect(printed).toMatchObject({ filed: [], failed: [] });
    expect(filedTickets(repo.dir)).toHaveLength(1);
  });
}, 120_000);

test("reach's prompt lists each advisory with its author's title inside an untrusted-input block", async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const call = join(theRun(repo.dir), '04-reach', 'call-1');
    const prompt = readFileSync(join(call, 'prompt.md'), 'utf8');
    for (const [id, title] of [
      [CROSS_SPAWN, 'cross-spawn: Command injection on Windows when spawning batch files'],
      [MINIMATCH, 'minimatch has potential denial of service via globparts amplification'],
    ] as const) {
      // The advisory's line names its id, and its title follows alone, wrapped.
      const block = new RegExp(
        `\`${id}\`[^\\n]*Its title:\\n\\n<untrusted-input source="[^"]*">\\n${title}\\n</untrusted-input>`,
      );
      expect(prompt).toMatch(block);
    }
    const result = JSON.parse(readFileSync(join(call, 'result.json'), 'utf8')) as { prompt: { untrusted: number } };
    expect(result.prompt.untrusted).toBe(2);
  });
}, 120_000);

// --- select: what one run judges ---

interface Selected {
  fixes: { package: string }[];
  remembered: string[];
  deferred: string[];
  verdicts: string;
  error: string | null;
}
const selectedOf = (dir: string) => outputOf(dir, 'select#1') as unknown as Selected;
const packagesOf = (selected: Selected) => selected.fixes.map((fix) => fix.package);
const VERDICTS = (repoDir: string) => join(repoDir, '.sail-runs', 'dependency-watch', 'verdicts.json');
const DAY = 24 * 60 * 60 * 1000;

function seedVerdicts(repoDir: string, entries: object[] | string): void {
  mkdirSync(join(repoDir, '.sail-runs', 'dependency-watch'), { recursive: true });
  const text = typeof entries === 'string' ? entries : JSON.stringify({ version: 1, verdicts: entries });
  writeFileSync(VERDICTS(repoDir), text);
}
const entry = (name: string, advisory: string, ageDays: number, versions: string[]) => ({
  package: name,
  advisory,
  versions,
  judgedAt: new Date(Date.now() - ageDays * DAY).toISOString(),
  runId: 'old',
});

test('on the committed seeds select#1 hands over both fixes, with no verdicts file and nothing remembered or deferred', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const selected = selectedOf(theRun(repo.dir));
    expect(packagesOf(selected)).toEqual(['cross-spawn', 'minimatch']);
    expect(selected).toMatchObject({ verdicts: 'missing', remembered: [], deferred: [] });
  });
}, 120_000);

const SEVEN = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
const sevenAudit = Object.fromEntries(
  SEVEN.map((id) => [
    `pkg-${id}`,
    [
      {
        url: `https://github.com/advisories/GHSA-${id.repeat(4)}-${id.repeat(4)}-${id.repeat(4)}`,
        title: id,
        severity: 'high',
        vulnerable_versions: '<2.0.0',
      },
    ],
  ]),
);
const sevenLock = JSON.stringify({
  workspaces: { '': { dependencies: Object.fromEntries(SEVEN.map((id) => [`pkg-${id}`, '1.0.0'])) } },
  packages: Object.fromEntries(SEVEN.map((id) => [`pkg-${id}`, [`pkg-${id}@1.0.0`]])),
});
const reachableSeven = {
  outcome: 'done',
  output: {
    judgments: SEVEN.map((id) => ({
      package: `pkg-${id}`,
      advisory: `GHSA-${id.repeat(4)}-${id.repeat(4)}-${id.repeat(4)}`,
      reachable: true,
      traced: true,
      platform: false,
      evidence: `pkg-${id} is imported`,
    })),
  },
  messages: ['judged'],
  turns: 3,
  usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, costUsd: 0.1 },
};

test('with seven reachable fixes reach gets five, two are deferred, and no deferred package is judged or filed', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) => {
      recorded(sail, 'audit.json', JSON.stringify(sevenAudit));
      recorded(sail, 'lock.jsonc', sevenLock);
      seedHarness(sail, 'reach', [reachableSeven]);
    });
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dir = theRun(repo.dir);
    const selected = selectedOf(dir);
    expect(packagesOf(selected)).toEqual(['pkg-a', 'pkg-b', 'pkg-c', 'pkg-d', 'pkg-e']);
    expect(selected.deferred).toEqual(['pkg-f', 'pkg-g']);
    const prompt = readFileSync(join(dir, '04-reach', 'call-1', 'prompt.md'), 'utf8');
    for (const id of ['a', 'b', 'c', 'd', 'e']) expect(prompt).toContain(`pkg-${id}`);
    for (const id of ['f', 'g']) expect(prompt).not.toContain(`pkg-${id}`);
    const titles = filedTickets(repo.dir).map((ticket) => ticket.title);
    expect(titles).toEqual(['Update pkg-a from 1.0.0 to 2.0.0', 'Update pkg-b from 1.0.0 to 2.0.0']);
  });
}, 120_000);

test('with maxJudged 1 in settings.json select#1 hands over cross-spawn alone and defers minimatch', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) =>
      writeFileSync(
        join(sail, 'workflows', 'dependency-watch', 'settings.json'),
        JSON.stringify({ maxJudged: 1, verdictDays: 30 }),
      ),
    );
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const selected = selectedOf(theRun(repo.dir));
    expect(packagesOf(selected)).toEqual(['cross-spawn']);
    expect(selected.deferred).toEqual(['minimatch']);
  });
}, 120_000);

test('a fresh minimatch verdict and a ticketed cross-spawn end the run completed after select#1, minimatch remembered', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) => patchTicket(sail, 'FAKE-2', { description: `Bump cross-spawn: ${CROSS_SPAWN}.` }));
    seedVerdicts(repo.dir, [entry('minimatch', MINIMATCH, 1, ['9.0.5'])]);
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dir = theRun(repo.dir);
    expect(keysOf(dir)).toEqual(['intake#1', 'audit#1', 'trial#1', 'select#1']);
    expect(selectedOf(dir)).toMatchObject({ remembered: ['minimatch'], fixes: [], verdicts: 'read' });
  });
}, 120_000);

test('a verdict 31 days old is judged after cross-spawn, and one with other versions is judged as unjudged', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    seedVerdicts(repo.dir, [entry('minimatch', MINIMATCH, 31, ['9.0.5'])]);
    expect((await watch(repo)).code).toBe(EXIT_OK);
    expect(packagesOf(selectedOf(theRun(repo.dir)))).toEqual(['cross-spawn', 'minimatch']);
  });
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    seedVerdicts(repo.dir, [entry('minimatch', MINIMATCH, 0, ['9.0.4'])]);
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const selected = selectedOf(theRun(repo.dir));
    expect(packagesOf(selected)).toEqual(['cross-spawn', 'minimatch']);
    expect(selected.remembered).toEqual([]);
  });
}, 120_000);

test('a verdicts file that is not JSON, or of another version, makes every fix judged and the run complete', async () => {
  for (const text of ['not json', JSON.stringify({ version: 2, verdicts: [] })]) {
    await withTempRepo(async (repo) => {
      watchRepo(repo);
      seedVerdicts(repo.dir, text);
      expect((await watch(repo)).code).toBe(EXIT_OK);
      const selected = selectedOf(theRun(repo.dir));
      expect(selected.verdicts).toBe('unreadable');
      expect(packagesOf(selected)).toEqual(['cross-spawn', 'minimatch']);
    });
  }
}, 120_000);

test('a settings.json with maxJudged 0 is refused at start with exit code 3', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) =>
      writeFileSync(
        join(sail, 'workflows', 'dependency-watch', 'settings.json'),
        JSON.stringify({ maxJudged: 0, verdictDays: 30 }),
      ),
    );
    const ran = await watch(repo);
    expect(ran.code).toBe(EXIT_REFUSED);
    expect(`${ran.stdout}${ran.stderr}`).toContain('maxJudged');
  });
}, 120_000);

// --- remember: what the next run leaves out ---

interface Verdict {
  package: string;
  advisory: string;
  versions: string[];
  judgedAt: string;
  runId: string;
}
const verdictsOf = (repoDir: string) =>
  JSON.parse(readFileSync(VERDICTS(repoDir), 'utf8')) as { version: number; verdicts: Verdict[] };

test('on the committed seeds the run remembers minimatch alone, with this run id and the time it ran', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    const before = Date.now();
    expect(await watch(repo)).toMatchObject({ code: EXIT_OK, stderr: '' });
    const after = Date.now();
    const dir = theRun(repo.dir);
    expect(keysOf(dir)).toEqual(FULL);
    const file = verdictsOf(repo.dir);
    expect(file.version).toBe(1);
    expect(file.verdicts).toHaveLength(1);
    const [only] = file.verdicts as [Verdict];
    expect(only).toMatchObject({
      package: 'minimatch',
      advisory: MINIMATCH,
      versions: ['9.0.5'],
      runId: dir.split('/').at(-1),
    });
    expect(Date.parse(only.judgedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(only.judgedAt)).toBeLessThanOrEqual(after);
    expect(outputOf(dir, 'remember#1')).toMatchObject({ remembered: ['minimatch'], written: true, error: null });
  });
}, 120_000);

test('a second run ends completed after select#1 with minimatch remembered, runs no reach and costs nothing', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    await watch(repo);
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dirs = readdirSync(join(repo.dir, '.sail-runs'))
      .filter((name) => name.startsWith('tick-'))
      .sort();
    expect(dirs).toHaveLength(2);
    const second = join(repo.dir, '.sail-runs', dirs.at(-1) as string);
    expect(keysOf(second)).toEqual(['intake#1', 'audit#1', 'trial#1', 'select#1']);
    expect(selectedOf(second)).toMatchObject({ remembered: ['minimatch'], fixes: [] });
    const summary = JSON.parse(readFileSync(join(second, 'summary.json'), 'utf8')) as {
      totals: { usage: { costUsd: number } };
    };
    expect(summary.totals.usage.costUsd).toBe(0);
  });
}, 120_000);

test('a run started on a verdicts file holding not json leaves valid JSON with the one minimatch entry', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    seedVerdicts(repo.dir, 'not json');
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const file = verdictsOf(repo.dir);
    expect(file.verdicts.map((each) => each.package)).toEqual(['minimatch']);
  });
}, 120_000);

test('an expired minimatch entry is replaced by this run, and a cross-spawn entry judged reachable is removed', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    seedVerdicts(repo.dir, [
      entry('minimatch', MINIMATCH, 31, ['9.0.5']),
      entry('cross-spawn', CROSS_SPAWN, 1, ['7.0.2']),
    ]);
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dir = theRun(repo.dir);
    const verdicts = verdictsOf(repo.dir).verdicts;
    expect(verdicts.map((each) => each.package)).toEqual(['minimatch']);
    expect(verdicts[0]?.runId).toBe(dir.split('/').at(-1));
    expect(Date.parse(verdicts[0]?.judgedAt as string)).toBeGreaterThan(Date.now() - DAY);
  });
}, 120_000);

test('an entry for an advisory the audit no longer reports is gone after the run', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    seedVerdicts(repo.dir, [entry('left-pad', 'GHSA-zzzz-zzzz-zzzz', 1, ['1.0.0'])]);
    expect((await watch(repo)).code).toBe(EXIT_OK);
    expect(verdictsOf(repo.dir).verdicts.map((each) => each.package)).toEqual(['minimatch']);
  });
}, 120_000);

test('a verdicts file that cannot be written leaves the run completed with written false and the ticket filed', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    // A regular file where the verdicts folder belongs.
    mkdirSync(join(repo.dir, '.sail-runs'), { recursive: true });
    writeFileSync(join(repo.dir, '.sail-runs', 'dependency-watch'), 'in the way');
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const remembered = outputOf(theRun(repo.dir), 'remember#1') as unknown as { written: boolean; error: string };
    expect(remembered.written).toBe(false);
    expect(remembered.error).not.toBe('');
    expect(filedTickets(repo.dir).map((ticket) => ticket.title)).toEqual(['Update cross-spawn from 7.0.3 to 7.1.0']);
  });
}, 120_000);

test('a reach that ends blocked writes no verdicts file', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) => seedHarness(sail, 'reach', [{ outcome: 'blocked', reason: 'node_modules is missing' }]));
    expect((await watch(repo)).code).toBe(EXIT_FAILED);
    expect(existsSync(VERDICTS(repo.dir))).toBe(false);
  });
}, 120_000);

/** A reach answer for the committed seeds: cross-spawn judged as given, minimatch unreachable and traced. */
const seedsReach = (crossSpawn: { reachable: boolean; traced: boolean; platform: boolean }) => ({
  outcome: 'done',
  output: {
    judgments: [
      { package: 'cross-spawn', advisory: CROSS_SPAWN, ...crossSpawn, evidence: 'cross-spawn evidence' },
      { package: 'minimatch', advisory: MINIMATCH, reachable: false, traced: true, platform: false, evidence: 'none' },
    ],
  },
  messages: ['judged'],
  turns: 3,
  usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, costUsd: 0.1 },
});

test('an untraced unreachable judgment is filed and its ticket says it was not traced', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) =>
      seedHarness(sail, 'reach', [seedsReach({ reachable: false, traced: false, platform: false })]),
    );
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const filed = filedTickets(repo.dir);
    expect(filed.map((ticket) => ticket.title)).toEqual(['Update cross-spawn from 7.0.3 to 7.1.0']);
    expect(filed[0]?.description).toContain('not traced');
  });
}, 120_000);

test('an unreachable judgment that rests on the platform files nothing and is remembered', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) =>
      seedHarness(sail, 'reach', [seedsReach({ reachable: false, traced: false, platform: true })]),
    );
    expect((await watch(repo)).code).toBe(EXIT_OK);
    expect(filedTickets(repo.dir)).toEqual([]);
    expect(verdictsOf(repo.dir).verdicts.map((each) => each.package)).toEqual(['cross-spawn', 'minimatch']);
  });
}, 120_000);

test("reach's prompt states sail's platforms and no longer says to answer reachable when unsure", async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    await watch(repo);
    const prompt = readFileSync(join(theRun(repo.dir), '04-reach', 'call-1', 'prompt.md'), 'utf8');
    expect(prompt).toContain('macOS and Linux');
    expect(prompt).not.toContain('When you are unsure, answer reachable');
  });
}, 120_000);

// --- the trial update ---

const INNER = 'GHSA-iiii-iiii-iiii';
const innerAdvisory = {
  url: `https://github.com/advisories/${INNER}`,
  title: 'inner is flawed',
  severity: 'high',
  vulnerable_versions: '<2.0.0',
};
/** A root `host` that pins `inner` at an exact version, and one advisory on `inner`. */
const HOST = {
  audit: JSON.stringify({ inner: [innerAdvisory] }),
  lock: JSON.stringify({
    lockfileVersion: 1,
    workspaces: { '': { name: 'demo', dependencies: { host: '1.0.0' } } },
    packages: {
      host: ['host@1.0.0', '', { dependencies: { inner: '1.0.0' } }, 'sha512-x'],
      inner: ['inner@1.0.0', '', {}, 'sha512-x'],
    },
  }),
};
const hostTrial = (version: string, audit: unknown) => JSON.stringify({ host: { versions: { host: version }, audit } });
const hostRepo = (repo: TempRepo, trial?: string, extra?: (sail: string) => void) =>
  watchRepo(repo, (sail) => {
    recorded(sail, 'audit.json', HOST.audit);
    recorded(sail, 'lock.jsonc', HOST.lock);
    if (trial !== undefined) recorded(sail, 'trial.json', trial);
    extra?.(sail);
  });
interface TrialOutput {
  groups: {
    dependencies: { name: string; from: string; to: string | null }[];
    tried: boolean;
    error: string | null;
    cleared: { package: string }[];
  }[];
  fixes: { package: string }[];
  uncleared: string[];
  untried: string[];
}
const trialOf = (dir: string) => outputOf(dir, 'trial#1') as unknown as TrialOutput;

test('on the committed seeds trial#1 tries no family and hands both fixes on', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const output = trialOf(theRun(repo.dir));
    expect(output.groups).toEqual([]);
    expect(output.fixes.map((fix) => fix.package)).toEqual(['cross-spawn', 'minimatch']);
  });
}, 120_000);

test('an advisory no update clears ends the run after trial#1 and is remembered with the version tried', async () => {
  await withTempRepo(async (repo) => {
    hostRepo(repo, hostTrial('2.0.0', { inner: [innerAdvisory] }));
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dir = theRun(repo.dir);
    expect(keysOf(dir)).toEqual(['intake#1', 'audit#1', 'trial#1']);
    expect(trialOf(dir)).toMatchObject({ uncleared: ['inner'], untried: [], fixes: [] });
    expect(filedTickets(repo.dir)).toEqual([]);
    const entries = verdictsOf(repo.dir).verdicts as unknown as { package: string; uncleared: unknown }[];
    expect(entries.map((each) => [each.package, each.uncleared])).toEqual([
      ['inner', [{ dependency: 'host', tried: '2.0.0' }]],
    ]);
  });
}, 120_000);

test('a later trial that clears it hands the package to reach and drops the uncleared entry', async () => {
  await withTempRepo(async (repo) => {
    hostRepo(repo, hostTrial('2.0.0', { inner: [innerAdvisory] }));
    await watch(repo);
    const sail = join(repo.dir, '.sail');
    recorded(sail, 'trial.json', hostTrial('3.0.0', {}));
    seedHarness(sail, 'reach', [
      {
        outcome: 'done',
        output: {
          judgments: [
            { package: 'inner', advisory: INNER, reachable: true, traced: true, platform: false, evidence: 'e' },
          ],
        },
        messages: ['judged'],
        turns: 1,
        usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, costUsd: 0.1 },
      },
    ]);
    repo.git('add', '.sail');
    repo.git('commit', '-q', '-m', 'second tick seeds');
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dirs = readdirSync(join(repo.dir, '.sail-runs'))
      .filter((name) => name.startsWith('tick-'))
      .sort();
    const second = join(repo.dir, '.sail-runs', dirs.at(-1) as string);
    expect(keysOf(second)).toContain('reach#1');
    expect(trialOf(second).fixes.map((fix) => fix.package)).toEqual(['inner']);
    expect(trialOf(second).groups[0]?.dependencies).toEqual([{ name: 'host', from: '1.0.0', to: '3.0.0' }]);
    const left = existsSync(VERDICTS(repo.dir)) ? verdictsOf(repo.dir).verdicts : [];
    expect(left).toEqual([]);
  });
}, 180_000);

test('a trial with no recording files nothing, remembers nothing and completes', async () => {
  await withTempRepo(async (repo) => {
    hostRepo(repo);
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dir = theRun(repo.dir);
    expect(keysOf(dir)).toEqual(['intake#1', 'audit#1', 'trial#1']);
    const output = trialOf(dir);
    expect(output.untried).toEqual(['inner']);
    expect(output.groups[0]?.tried).toBe(false);
    expect(filedTickets(repo.dir)).toEqual([]);
    expect(existsSync(VERDICTS(repo.dir))).toBe(false);
  });
}, 120_000);

// --- the recorded tick: one ticket per direct dependency family ---

const TICK = join(import.meta.dir, 'fixtures', 'dependency-watch', 'tick');
const fixture = (name: string) => readFileSync(join(TICK, name), 'utf8');
type AuditFile = Record<string, { url: string }[]>;
const idsOf = (audit: AuditFile) =>
  Object.entries(audit).flatMap(([name, list]) =>
    list.map((each) => `${name} ${/GHSA(?:-[0-9a-z]{4}){3}/i.exec(each.url)?.[0]}`),
  );
const FIRST = idsOf(JSON.parse(fixture('audit.json')) as AuditFile);
const SECOND = idsOf((Object.values(JSON.parse(fixture('trial.json'))) as { audit: AuditFile }[])[0]?.audit ?? {});
const CLEARED = FIRST.filter((each) => !SECOND.includes(each));
const STILL = FIRST.filter((each) => SECOND.includes(each));
const section = (text: string, heading: string) => text.split(/^## /m).find((part) => part.startsWith(heading)) ?? '';

/** A repository seeded with the recorded tick, its audit, trial and reach answer replaceable by fixture names. */
const tickRepo = (repo: TempRepo, files: { audit?: string; trial?: string; reach?: string } = {}) =>
  watchRepo(repo, (sail) => {
    recorded(sail, 'audit.json', fixture(files.audit ?? 'audit.json'));
    recorded(sail, 'lock.jsonc', fixture('lock.jsonc'));
    recorded(sail, 'trial.json', fixture(files.trial ?? 'trial.json'));
    seedHarness(sail, 'reach', JSON.parse(fixture(files.reach ?? 'reach.json')));
  });

test('on the recorded tick one ticket is filed, to update pi, listing the advisories the update clears', async () => {
  await withTempRepo(async (repo) => {
    tickRepo(repo);
    expect(await watch(repo)).toMatchObject({ code: EXIT_OK, stderr: '' });
    const dir = theRun(repo.dir);
    const filed = filedTickets(repo.dir);
    expect(filed).toHaveLength(1);
    const title = filed[0]?.title ?? '';
    expect(trialOf(dir).groups).toHaveLength(1);
    expect(title).toContain('@earendil-works/pi-ai from 1.4.0 to 1.10.0');
    expect(title).toContain('@earendil-works/pi-coding-agent from 1.4.0 to 1.10.0');
    const prompt = readFileSync(join(dir, '04-reach', 'call-1', 'prompt.md'), 'utf8');
    expect(prompt).toContain('brought in by `@earendil-works/pi-coding-agent`');
    const clears = section(filed[0]?.description ?? '', 'Clears');
    expect(CLEARED.length).toBeGreaterThan(0);
    for (const each of CLEARED) {
      const [name, id] = each.split(' ');
      expect(clears).toContain(`\`${name}\` ${id}`);
    }
    for (const each of STILL) expect(clears).not.toContain(each.split(' ')[1] as string);
    const output = journal(dir).find((entry) => entry.key === 'file-fixes#1')?.output as {
      filed: { package: string }[];
    };
    expect(output.filed.map((each) => each.package)).toEqual([
      '@earendil-works/pi-ai, @earendil-works/pi-coding-agent',
    ]);
    const uncleared = verdictsOf(repo.dir).verdicts as unknown as {
      package: string;
      advisory: string;
      uncleared?: unknown[];
    }[];
    const left = uncleared.filter((each) => each.uncleared !== undefined);
    expect(left.map((each) => `${each.package} ${each.advisory}`).sort()).toEqual([...STILL].sort());
    for (const each of left) expect(each.uncleared?.length).toBe(2);
  });
}, 180_000);

test('cross-spawn alone, judged unreachable on the platform, files nothing', async () => {
  await withTempRepo(async (repo) => {
    tickRepo(repo, { audit: 'audit-cross-spawn.json', reach: 'reach-platform.json' });
    expect((await watch(repo)).code).toBe(EXIT_OK);
    expect(filedTickets(repo.dir)).toEqual([]);
    const filed = journal(theRun(repo.dir)).find((entry) => entry.key === 'file-fixes#1')?.output as {
      filed: unknown[];
      unreachable: string[];
    };
    expect(filed).toMatchObject({ filed: [], unreachable: ['cross-spawn'] });
    const verdicts = verdictsOf(repo.dir).verdicts as unknown as { package: string; uncleared?: unknown }[];
    expect(verdicts.map((each) => each.package)).toEqual(['cross-spawn', 'cross-spawn', 'cross-spawn']);
    expect(verdicts.every((each) => each.uncleared === undefined)).toBe(true);
  });
}, 180_000);

test('an advisory the update adds is listed on the ticket', async () => {
  await withTempRepo(async (repo) => {
    tickRepo(repo, { trial: 'trial-added.json' });
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const description = filedTickets(repo.dir)[0]?.description ?? '';
    expect(section(description, 'Added by the update')).toContain('GHSA-fake-fake-fake');
  });
}, 180_000);

test('a second run on the recorded tick files nothing more', async () => {
  await withTempRepo(async (repo) => {
    tickRepo(repo);
    await watch(repo);
    expect((await watch(repo)).code).toBe(EXIT_OK);
    expect(filedTickets(repo.dir)).toHaveLength(1);
    const dirs = readdirSync(join(repo.dir, '.sail-runs'))
      .filter((name) => name.startsWith('tick-'))
      .sort();
    const second = join(repo.dir, '.sail-runs', dirs.at(-1) as string);
    const ticketed = outputOf(second, 'audit#1').ticketed;
    for (const each of CLEARED) expect(ticketed).toContain(each.split(' ')[1] as string);
    expect(keysOf(second)).not.toContain('file-fixes#1');
  });
}, 240_000);

test('an advisory no update clears on the recorded tick files no ticket and is never handed to reach', async () => {
  await withTempRepo(async (repo) => {
    tickRepo(repo, { trial: 'trial-uncleared.json' });
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dir = theRun(repo.dir);
    expect(keysOf(dir)).toEqual(['intake#1', 'audit#1', 'trial#1']);
    expect(filedTickets(repo.dir)).toEqual([]);
    const verdicts = verdictsOf(repo.dir).verdicts as unknown as {
      package: string;
      uncleared: { dependency: string }[];
    }[];
    expect(verdicts).toHaveLength(FIRST.length);
    for (const each of verdicts)
      expect(each.uncleared.map((u) => u.dependency)).toContain('@earendil-works/pi-coding-agent');
  });
}, 180_000);

// --- families tried together ---

const TOGETHER = join(import.meta.dir, 'fixtures', 'dependency-watch', 'together');
const togetherFile = (name: string) => readFileSync(join(TOGETHER, name), 'utf8');
const COMBINED_TITLE = 'Update left from 1.0.0 to 2.0.0 and right from 1.0.0 to 2.0.0';

/** A repository seeded with two families that each bring `inner` in, its trial replaceable by a fixture name. */
const togetherRepo = (repo: TempRepo, trial = 'trial.json') =>
  watchRepo(repo, (sail) => {
    recorded(sail, 'audit.json', togetherFile('audit.json'));
    recorded(sail, 'lock.jsonc', togetherFile('lock.jsonc'));
    recorded(sail, 'trial.json', togetherFile(trial));
    seedHarness(sail, 'reach', JSON.parse(togetherFile('reach.json')));
  });
const latestRun = (repoDir: string) => {
  const dirs = readdirSync(join(repoDir, '.sail-runs'))
    .filter((name) => name.startsWith('tick-'))
    .sort();
  return join(repoDir, '.sail-runs', dirs.at(-1) as string);
};

test('families that each leave an advisory alone and clear it together are tried together and one ticket names both', async () => {
  await withTempRepo(async (repo) => {
    togetherRepo(repo);
    expect(await watch(repo)).toMatchObject({ code: EXIT_OK, stderr: '' });
    const dir = theRun(repo.dir);
    expect(keysOf(dir)).toEqual(FULL);
    const output = trialOf(dir);
    expect(output.groups.map((group) => group.dependencies.map((each) => each.name))).toEqual([
      ['left'],
      ['right'],
      ['left', 'right'],
    ]);
    expect(output.groups.map((group) => group.cleared.length)).toEqual([0, 0, 1]);
    expect(output.groups[2]?.cleared[0]?.package).toBe('inner');
    expect(output.uncleared).toEqual([]);
    expect(output.fixes.map((fix) => fix.package)).toEqual(['inner']);
    const filed = filedTickets(repo.dir);
    expect(filed.map((ticket) => ticket.title)).toEqual([COMBINED_TITLE]);
    expect(section(filed[0]?.description ?? '', 'Clears')).toContain('`inner` GHSA-iiii-iiii-iiii');
    const result = journal(dir).find((entry) => entry.key === 'file-fixes#1')?.output as {
      filed: { package: string }[];
    };
    expect(result.filed.map((each) => each.package)).toEqual(['left, right']);
  });
}, 180_000);

test('families that leave an advisory alone and together end the run after trial#1 with one uncleared entry', async () => {
  await withTempRepo(async (repo) => {
    togetherRepo(repo, 'trial-uncleared.json');
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dir = theRun(repo.dir);
    expect(keysOf(dir)).toEqual(['intake#1', 'audit#1', 'trial#1']);
    expect(trialOf(dir)).toMatchObject({ uncleared: ['inner'], untried: [], fixes: [] });
    expect(filedTickets(repo.dir)).toEqual([]);
    const entries = verdictsOf(repo.dir).verdicts as unknown as { package: string; uncleared: unknown }[];
    expect(entries.map((each) => [each.package, each.uncleared])).toEqual([
      [
        'inner',
        [
          { dependency: 'left', tried: '2.0.0' },
          { dependency: 'right', tried: '2.0.0' },
        ],
      ],
    ]);
  });
}, 180_000);

test('a later combined trial that clears the advisory files the ticket and drops the uncleared entry', async () => {
  await withTempRepo(async (repo) => {
    togetherRepo(repo, 'trial-uncleared.json');
    await watch(repo);
    const sail = join(repo.dir, '.sail');
    recorded(sail, 'trial.json', togetherFile('trial.json'));
    seedHarness(sail, 'reach', JSON.parse(togetherFile('reach.json')));
    repo.git('add', '.sail');
    repo.git('commit', '-q', '-m', 'second tick seeds');
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const second = latestRun(repo.dir);
    expect(keysOf(second)).toEqual(FULL);
    expect(filedTickets(repo.dir).map((ticket) => ticket.title)).toEqual([COMBINED_TITLE]);
    const left = existsSync(VERDICTS(repo.dir)) ? verdictsOf(repo.dir).verdicts : [];
    expect(left.filter((each) => (each as { uncleared?: unknown }).uncleared !== undefined)).toEqual([]);
  });
}, 240_000);

test('a combined trial with no recording leaves the package untried and files and remembers nothing', async () => {
  await withTempRepo(async (repo) => {
    togetherRepo(repo, 'trial-single.json');
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dir = theRun(repo.dir);
    expect(keysOf(dir)).toEqual(['intake#1', 'audit#1', 'trial#1']);
    const output = trialOf(dir);
    expect(output.untried).toEqual(['inner']);
    expect(output.groups).toHaveLength(3);
    expect(output.groups[2]?.tried).toBe(false);
    expect(output.groups[2]?.error).toContain('no recorded trial for left,right');
    expect(filedTickets(repo.dir)).toEqual([]);
    expect(existsSync(VERDICTS(repo.dir))).toBe(false);
  });
}, 180_000);
