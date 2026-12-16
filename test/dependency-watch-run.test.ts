// sail's own `dependency-watch` workflow, end to end through the CLI on the fakes: `sail run --workflow dependency-watch`
// in a temporary repository that holds a copy of the repository's own `.sail/`. The audit reads the recorded advisories
// and lockfile in `.sail/fake/dependency-watch/`.
import { expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_FAILED, EXIT_OK } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { patchTicket, seedHarness } from './helpers/fixture';
import { onlyRun } from './helpers/groom-fixture';
import { writeOwnSail } from './helpers/own-sail';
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
    const audit = outputOf(onlyRun(repo.dir), 'audit#1');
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
    const dir = onlyRun(repo.dir);
    expect(keysOf(dir)).toEqual(['intake#1', 'audit#1']);
    expect(outputOf(dir, 'audit#1')).toMatchObject({ reached: true, advisories: 0, fixes: [] });
  });
}, 120_000);

test('a feed that is no advisory report ends completed after audit#1 with reached false', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) => recorded(sail, 'audit.json', 'error: could not reach the registry'));
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dir = onlyRun(repo.dir);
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
    const audit = outputOf(onlyRun(repo.dir), 'audit#1');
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
    const dir = onlyRun(repo.dir);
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
const FULL = ['intake#1', 'audit#1', 'reach#1', 'file-fixes#1'];

test('on the committed seeds one ticket is filed for the reachable package, unstarted, labelled bug core groom', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    expect(await watch(repo)).toMatchObject({ code: EXIT_OK, stderr: '' });
    expect(keysOf(onlyRun(repo.dir))).toEqual(FULL);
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
    const dir = onlyRun(repo.dir);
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
    const first = onlyRun(repo.dir);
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
    expect(keysOf(onlyRun(repo.dir))).toEqual(['intake#1', 'audit#1', 'reach#1']);
    expect(filedTickets(repo.dir)).toEqual([]);
  });
}, 120_000);

test('each filed ticket is one ticket:created event under the key file-fixes#1', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    await watch(repo);
    const events = readFileSync(join(onlyRun(repo.dir), 'events.ndjson'), 'utf8')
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
    const dir = onlyRun(repo.dir);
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
    const call = join(onlyRun(repo.dir), '03-file-fixes', 'call-1');
    const stage = join(repo.dir, '.sail', 'workflows', 'dependency-watch', 'stages', '03-file-fixes', 'file-fixes.mjs');
    const tmp = join(repo.dir, '.sail-runs', 'again-tmp');
    mkdirSync(tmp, { recursive: true });
    const again = Bun.spawnSync([process.execPath, stage], {
      cwd: repo.dir,
      env: {
        ...repo.env,
        PATH: `${join(import.meta.dir, '..', 'bin')}:${repo.env.PATH}`,
        SAIL_CONFIG: join(repo.dir, '.sail', 'project.yaml'),
        INPUT_FIXES: join(call, 'in', 'fixes.json'),
        INPUT_REACH: join(call, 'in', 'reach.json'),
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
    const call = join(onlyRun(repo.dir), '02-reach', 'call-1');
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
