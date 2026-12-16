// A model alias's backups (runtime.ts, call.ts): a try that hits the usage limit goes on at once as a new try of the
// same call on the alias's next backup whose harness key has no hold, and the limited key is held machine-wide so later
// calls and runs start on the backup. The fixture's ticket-to-pr runs on two fake harnesses: the default one, and `second`,
// whose `account` gives it the key `fake:second`. Each case has a temp repository and a machine directory of its own.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HarnessScript, ScriptedAnswer } from '../../src/adapters/fake/harness';
import { activeHolds, holdsDir, readHold, releaseHold } from '../../src/engine/holds';
import { readJournal } from '../../src/engine/journal';
import { type RunEnd, resumeWorkflow, runSeededWorkflow, runWorkflow } from '../../src/engine/runtime';
import { formatIssue, validateRunDir } from '../../src/engine/schemas';
import { readEvents } from '../../src/events/consumers/ndjson';
import type { SailEvent } from '../../src/events/types';
import { fakeAdapters } from '../helpers/adapters';
import { writeHarnessScript } from '../helpers/agent-fixture';
import { copyFixture, edit } from '../helpers/fixture';
import { commitBranch, seedPullRequests, writePrWorkflow } from '../helpers/pr-workflow';
import { copyRun } from '../helpers/stub-workflow';
import { withTempRepo } from '../helpers/temp-repo';

const RESETS_AT = '2099-01-01T00:00:00.000Z';
const LIMIT: ScriptedAnswer = { outcome: 'error', reason: 'usage_limit', message: 'limit', resetsAt: RESETS_AT };

let machine = '';
const saved = process.env.SAIL_HOME;
beforeEach(() => {
  machine = mkdtempSync(join(tmpdir(), 'sail-backup-'));
  process.env.SAIL_HOME = machine;
});
afterEach(() => {
  if (saved === undefined) delete process.env.SAIL_HOME;
  else process.env.SAIL_HOME = saved;
  rmSync(machine, { recursive: true, force: true });
});

const scriptPath = (repoDir: string, name: string) => join(repoDir, '.sail', 'fake', name);
const scriptIn = (repoDir: string, name = 'harness.json'): HarnessScript =>
  JSON.parse(readFileSync(scriptPath(repoDir, name), 'utf8')) as HarnessScript;

/**
 * The fixture with both aliases backed up on `second`, a fake harness on its own account scripted as the default one,
 * and `limited` the stages whose first answer on the default harness is the usage limit.
 */
function backedUp(repoDir: string, limited: string[] = ['spec'], backup = 'backup-model'): void {
  const sail = copyFixture(repoDir);
  edit(
    sail,
    'project.yaml',
    '  workspace: { use: fake }\n',
    '  workspace: { use: fake }\n  harnesses: { second: { use: fake, account: second, script: ./fake/second.json } }\n',
  );
  edit(
    sail,
    'project.yaml',
    'models: { default: claude-sonnet-5, deep: claude-opus-5-5 }',
    `models:\n  default: { model: claude-sonnet-5, backups: [{ harness: second, model: ${backup} }] }\n  deep: { model: claude-opus-5-5, backups: [{ harness: second, model: ${backup} }] }`,
  );
  const script = scriptIn(repoDir);
  writeFileSync(scriptPath(repoDir, 'second.json'), JSON.stringify(script));
  for (const stage of limited) script[`${stage}#1`] = [LIMIT, ...(script[`${stage}#1`] ?? script[stage] ?? [])];
  writeHarnessScript(repoDir, script);
}

async function ran(cwd: string, more: { ticket?: string; force?: boolean; workflow?: string } = {}): Promise<RunEnd> {
  const end = await runWorkflow({
    cwd,
    adapters: await fakeAdapters(cwd),
    workflow: more.workflow ?? 'ticket-to-pr',
    ticket: more.ticket ?? 'FAKE-1',
    ...(more.force === undefined ? {} : { force: more.force }),
  });
  if ('refused' in end) throw new Error(`refused: ${end.refused}`);
  return end;
}

const starts = (dir: string, key: string) =>
  readEvents(dir)
    .filter((event) => event.type === 'stage:start' && event.key === key)
    .map((event) => event as Extract<SailEvent, { type: 'stage:start' }>);
const summarized = (dir: string, key: string) =>
  starts(dir, key).map(({ try: tryNumber, model, harness, backup }) => ({ try: tryNumber, model, harness, backup }));
const issuesOf = (dir: string) => validateRunDir(dir).issues.map(formatIssue);

test('a call whose first model hits the usage limit completes on the alias backup as its next try, with no run:suspended, and holds the limited key', async () => {
  await withTempRepo(async (repo) => {
    backedUp(repo.dir);
    const end = await ran(repo.dir);
    const list = readEvents(end.dir);
    const ended = list.find((event) => event.type === 'stage:end' && event.key === 'spec#1' && event.try === 2);
    if (ended?.type !== 'stage:end') throw new Error('no second try of spec#1 ended');
    const result = JSON.parse(readFileSync(join(end.dir, ended.resultPath), 'utf8')) as {
      harness: { model: string; backup?: boolean };
    };
    expect({
      status: end.status,
      suspended: list.some((event) => event.type === 'run:suspended'),
      spec: summarized(end.dir, 'spec#1'),
      result: { model: result.harness.model, backup: result.harness.backup },
      hold: readHold(machine, 'fake')?.until,
      holds: readdirSync(holdsDir(machine)),
      journal: readJournal(end.dir).entries.some((entry) => entry.key === 'spec#1' && entry.outcome === 'done'),
      issues: issuesOf(end.dir),
    }).toEqual({
      status: 'completed',
      suspended: false,
      spec: [
        { try: 1, model: 'claude-opus-5-5', harness: undefined, backup: undefined },
        { try: 2, model: 'backup-model', harness: 'second', backup: true },
      ],
      result: { model: 'backup-model', backup: true },
      hold: RESETS_AT,
      holds: ['fake.json'],
      journal: true,
      issues: [],
    });
  });
});

/** A second run in a repository of its own, since a process runs one run per `.sail/`. */
async function secondRun(more: { limited?: string[]; clock?: () => Date } = {}): Promise<RunEnd> {
  return withTempRepo(async (repo) => {
    backedUp(repo.dir, more.limited ?? []);
    const end = await runWorkflow({
      cwd: repo.dir,
      adapters: await fakeAdapters(repo.dir),
      workflow: 'ticket-to-pr',
      ticket: 'FAKE-1',
      ...(more.clock === undefined ? {} : { clock: more.clock }),
    });
    if ('refused' in end) throw new Error(end.refused);
    return { ...end, dir: copyOut(end.dir) };
  });
}

/** Copies a run directory out of its temp repository, so its events can be read after the repository is gone. */
function copyOut(dir: string): string {
  const to = mkdtempSync(join(machine, 'run-'));
  cpSync(dir, to, { recursive: true });
  return to;
}

test('while the hold lasts every later call starts on the backup at try 1, and so does the first call of a second run', async () => {
  await withTempRepo(async (repo) => {
    backedUp(repo.dir);
    const first = await ran(repo.dir);
    const later = readEvents(first.dir).filter(
      (event) => event.type === 'stage:start' && event.kind === 'agent' && event.key !== 'spec#1',
    );
    expect(later.length).toBeGreaterThan(0);
    expect(later.map((event) => event.type === 'stage:start' && [event.try, event.backup])).toEqual(
      later.map(() => [1, true]),
    );
    const second = await secondRun();
    expect({ status: second.status, spec: summarized(second.dir, 'spec#1') }).toEqual({
      status: 'completed',
      spec: [{ try: 1, model: 'backup-model', harness: 'second', backup: true }],
    });
  });
});

test('after a release a new call starts on the first model again, and a hold that has passed holds nothing', async () => {
  await withTempRepo(async (repo) => {
    backedUp(repo.dir);
    await ran(repo.dir);
    const past = await secondRun({ clock: () => new Date('2100-01-01T00:00:00.000Z') });
    releaseHold(machine, 'fake', new Date());
    expect(activeHolds(machine, ['fake'], new Date())).toEqual([]);
    const released = await secondRun();
    expect([summarized(past.dir, 'spec#1')[0], summarized(released.dir, 'spec#1')[0]]).toEqual([
      { try: 1, model: 'claude-opus-5-5', harness: undefined, backup: undefined },
      { try: 1, model: 'claude-opus-5-5', harness: undefined, backup: undefined },
    ]);
  });
});

test('a run whose alias has no backups suspends with usage_limit after one try and writes no hold', async () => {
  await withTempRepo(async (repo) => {
    copyFixture(repo.dir);
    const script = scriptIn(repo.dir);
    script['spec#1'] = [LIMIT, ...(script['spec#1'] ?? script.spec ?? [])];
    writeHarnessScript(repo.dir, script);
    const end = await ran(repo.dir);
    expect({
      status: end.status,
      stopReason: end.stopReason,
      tries: starts(end.dir, 'spec#1').length,
      holds: existsSync(holdsDir(machine)) ? readdirSync(holdsDir(machine)) : [],
    }).toEqual({ status: 'suspended', stopReason: 'usage_limit', tries: 1, holds: [] });
  });
});

test('a harness error on an alias with backups starts no backup try', async () => {
  await withTempRepo(async (repo) => {
    backedUp(repo.dir, []);
    const script = scriptIn(repo.dir);
    script['spec#1'] = [{ outcome: 'error', reason: 'harness', message: 'boom' } as ScriptedAnswer];
    writeHarnessScript(repo.dir, script);
    const end = await ran(repo.dir);
    expect({
      status: end.status,
      tries: starts(end.dir, 'spec#1').map((event) => event.backup),
      holds: existsSync(holdsDir(machine)) ? readdirSync(holdsDir(machine)) : [],
    }).toEqual({ status: 'failed', tries: [undefined], holds: [] });
  });
});

test('a seeded run whose first model is limited completes on the backup', async () => {
  await withTempRepo(async (from) => {
    backedUp(from.dir, []);
    const source = await ran(from.dir);
    await withTempRepo(async (repo) => {
      copyRun(from.dir, repo.dir);
      const script = scriptIn(repo.dir);
      script['spec#1'] = [LIMIT, ...(script['spec#1'] ?? script.spec ?? [])];
      writeHarnessScript(repo.dir, script);
      const end = await runSeededWorkflow({
        cwd: repo.dir,
        fromRun: source.runId,
        stage: 'spec',
        adapters: await fakeAdapters(repo.dir),
      });
      if ('refused' in end) throw new Error(end.refused);
      expect({
        spec: summarized(end.dir, 'spec#1'),
        suspended: readEvents(end.dir).some((event) => event.type === 'run:suspended'),
      }).toEqual({
        spec: [
          { try: 1, model: 'claude-opus-5-5', harness: undefined, backup: undefined },
          { try: 2, model: 'backup-model', harness: 'second', backup: true },
        ],
        suspended: false,
      });
    });
  });
});

test('a group of limited calls each retries on the backup', async () => {
  await withTempRepo(async (repo) => {
    backedUp(repo.dir, ['style', 'architecture']);
    const end = await ran(repo.dir, { workflow: 'review' });
    expect({
      status: end.status,
      style: summarized(end.dir, 'style#1').map((each) => each.backup),
      architecture: summarized(end.dir, 'architecture#1').map((each) => each.backup),
      suspended: readEvents(end.dir).some((event) => event.type === 'run:suspended'),
    }).toEqual({
      status: 'completed',
      style: [undefined, true],
      architecture: [undefined, true],
      suspended: false,
    });
  });
});

const T1 = '2098-01-01T00:00:00.000Z';

test('with every target limited the run suspends on the earliest reset and its key, and a resume past it starts the call on the target whose hold ended', async () => {
  await withTempRepo(async (from) => {
    backedUp(from.dir);
    const second = scriptIn(from.dir, 'second.json');
    second['spec#1'] = [{ ...LIMIT, resetsAt: T1 } as ScriptedAnswer];
    writeFileSync(scriptPath(from.dir, 'second.json'), JSON.stringify(second));
    const end = await ran(from.dir);
    const list = readEvents(end.dir);
    expect({
      status: end.status,
      stopReason: end.stopReason,
      resetsAt: end.resetsAt,
      suspended: list
        .filter((event) => event.type === 'run:suspended')
        .map(({ type: _t, seq: _s, ts: _ts, runId: _r, ...rest }) => rest),
      tries: summarized(end.dir, 'spec#1').map((each) => each.backup),
      holds: readdirSync(holdsDir(machine)).sort(),
      journaled: readJournal(end.dir).entries.some((entry) => entry.key === 'spec#1'),
    }).toEqual({
      status: 'suspended',
      stopReason: 'usage_limit',
      resetsAt: T1,
      suspended: [
        {
          stopReason: 'usage_limit',
          key: 'spec#1',
          resetsAt: T1,
          harnessKey: 'fake:second',
          harnessKeys: ['fake', 'fake:second'],
        },
      ],
      tries: [undefined, true],
      holds: ['fake%3Asecond.json', 'fake.json'],
      journaled: false,
    });
    await withTempRepo(async (repo) => {
      copyRun(from.dir, repo.dir);
      const fresh = scriptIn(repo.dir, 'second.json');
      fresh['spec#1'] = [
        (scriptIn(repo.dir)['spec#1'] ?? [])[1] ?? (scriptIn(repo.dir).spec ?? [])[0],
      ] as ScriptedAnswer[];
      writeFileSync(scriptPath(repo.dir, 'second.json'), JSON.stringify(fresh));
      const resumed = await resumeWorkflow({
        cwd: repo.dir,
        runId: end.runId,
        adapters: await fakeAdapters(repo.dir),
        clock: () => new Date('2098-06-01T00:00:00.000Z'),
      });
      if ('refused' in resumed) throw new Error(resumed.refused);
      expect({ status: resumed.status, spec: summarized(resumed.dir, 'spec#1').slice(2) }).toEqual({
        status: 'completed',
        spec: [{ try: 3, model: 'backup-model', harness: 'second', backup: true }],
      });
    });
  });
});

test('a pull-request start whose first model is limited completes on the backup (review R1)', async () => {
  await withTempRepo(async (repo) => {
    backedUp(repo.dir, []);
    const sail = join(repo.dir, '.sail');
    writePrWorkflow(sail, 'review-pr');
    commitBranch(repo, 'sail/FAKE-1-add-a-greeting', 'greet.txt');
    seedPullRequests(sail, repo, [{ number: 1, head: 'sail/FAKE-1-add-a-greeting', ticketKey: 'FAKE-1' }]);
    const script = scriptIn(repo.dir);
    writeFileSync(scriptPath(repo.dir, 'second.json'), JSON.stringify(script));
    script['review#1'] = [LIMIT, ...(script['review#1'] ?? [])];
    writeHarnessScript(repo.dir, script);
    const end = await ran(repo.dir, { ticket: '#1', workflow: 'review-pr' });
    expect({
      status: end.status,
      review: summarized(end.dir, 'review#1'),
      suspended: readEvents(end.dir).some((event) => event.type === 'run:suspended'),
    }).toEqual({
      status: 'completed',
      review: [
        { try: 1, model: 'claude-sonnet-5', harness: undefined, backup: undefined },
        { try: 2, model: 'backup-model', harness: 'second', backup: true },
      ],
      suspended: false,
    });
  });
});

test('a resumed run whose call hits the limit again completes on the backup (review R1)', async () => {
  await withTempRepo(async (from) => {
    backedUp(from.dir);
    const second = scriptIn(from.dir, 'second.json');
    second['spec#1'] = [{ ...LIMIT, resetsAt: T1 } as ScriptedAnswer];
    writeFileSync(scriptPath(from.dir, 'second.json'), JSON.stringify(second));
    const end = await ran(from.dir);
    expect(end.status).toBe('suspended');
    await withTempRepo(async (repo) => {
      copyRun(from.dir, repo.dir);
      const fresh = scriptIn(repo.dir, 'second.json');
      fresh['spec#1'] = [
        (scriptIn(repo.dir)['spec#1'] ?? [])[1] ?? (scriptIn(repo.dir).spec ?? [])[0],
      ] as ScriptedAnswer[];
      writeFileSync(scriptPath(repo.dir, 'second.json'), JSON.stringify(fresh));
      const first = scriptIn(repo.dir);
      first['spec#1'] = [LIMIT, LIMIT, LIMIT];
      writeHarnessScript(repo.dir, first);
      // Past both holds: the resume starts on the first model, which is limited again, and goes on on the backup.
      const resumed = await resumeWorkflow({
        cwd: repo.dir,
        runId: end.runId,
        adapters: await fakeAdapters(repo.dir),
        clock: () => new Date('2100-01-01T00:00:00.000Z'),
      });
      if ('refused' in resumed) throw new Error(resumed.refused);
      expect({
        status: resumed.status,
        spec: summarized(resumed.dir, 'spec#1').slice(2),
        suspended: readEvents(resumed.dir).filter((event) => event.type === 'run:suspended').length,
      }).toEqual({
        status: 'completed',
        spec: [
          { try: 3, model: 'claude-opus-5-5', harness: undefined, backup: undefined },
          { try: 4, model: 'backup-model', harness: 'second', backup: true },
        ],
        suspended: 1,
      });
    });
  });
});

test('a limited call whose alias has no backups names its harness key on run:suspended, its account included (review R2)', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    edit(sail, 'project.yaml', '  harness: { use: fake }\n', '  harness: { use: fake, account: first }\n');
    const script = scriptIn(repo.dir);
    script['spec#1'] = [LIMIT, ...(script['spec#1'] ?? script.spec ?? [])];
    writeHarnessScript(repo.dir, script);
    const end = await ran(repo.dir);
    expect(
      readEvents(end.dir)
        .filter((event) => event.type === 'run:suspended')
        .map(({ type: _t, seq: _s, ts: _ts, runId: _r, ...rest }) => rest),
    ).toEqual([{ stopReason: 'usage_limit', key: 'spec#1', resetsAt: RESETS_AT, harnessKey: 'fake:first' }]);
  });
});

/**
 * The fixture with both aliases backed up on harness `second`, whose model `no-login-model` has no login, and when
 * `working` also on `third`, which runs `backup-model`. The first model of `spec#1` hits the usage limit.
 */
function loginlessBackup(repoDir: string, working: boolean): void {
  const sail = copyFixture(repoDir);
  const third = working ? ', third: { use: fake, account: third, script: ./fake/third.json }' : '';
  edit(
    sail,
    'project.yaml',
    '  workspace: { use: fake }\n',
    `  workspace: { use: fake }\n  harnesses: { second: { use: fake, account: second, script: ./fake/second.json, unavailable: { no-login-model: credential } }${third} }\n`,
  );
  const targets = `[{ harness: second, model: no-login-model }${working ? ', { harness: third, model: backup-model }' : ''}]`;
  edit(
    sail,
    'project.yaml',
    'models: { default: claude-sonnet-5, deep: claude-opus-5-5 }',
    `models:\n  default: { model: claude-sonnet-5, backups: ${targets} }\n  deep: { model: claude-opus-5-5, backups: ${targets} }`,
  );
  const script = scriptIn(repoDir);
  writeFileSync(scriptPath(repoDir, 'second.json'), JSON.stringify(script));
  writeFileSync(scriptPath(repoDir, 'third.json'), JSON.stringify(script));
  script['spec#1'] = [LIMIT, ...(script['spec#1'] ?? script.spec ?? [])];
  writeHarnessScript(repoDir, script);
}

const skippedIn = (dir: string) =>
  readEvents(dir).flatMap((event) =>
    event.type === 'backup:skipped'
      ? [{ key: event.key, model: event.model, harness: event.harness, reason: event.reason }]
      : [],
  );

test('a limited call skips a backup with no login, holds only the first key, and completes on the next backup', async () => {
  await withTempRepo(async (repo) => {
    loginlessBackup(repo.dir, true);
    const end = await ran(repo.dir);
    const names = readEvents(end.dir).flatMap((event) =>
      event.type === 'stage:start' && event.key === 'spec#1' ? [event.model] : [],
    );
    expect({
      status: end.status,
      skipped: skippedIn(end.dir).filter((event) => event.key === 'spec#1'),
      spec: summarized(end.dir, 'spec#1'),
      ranOnLoginless: names.includes('no-login-model'),
      holds: readdirSync(holdsDir(machine)),
      suspended: readEvents(end.dir).some((event) => event.type === 'run:suspended'),
      issues: issuesOf(end.dir),
    }).toEqual({
      status: 'completed',
      skipped: [
        {
          key: 'spec#1',
          model: 'no-login-model',
          harness: 'second',
          reason: 'no login for no-login-model: run sail login fake',
        },
      ],
      spec: [
        { try: 1, model: 'claude-opus-5-5', harness: undefined, backup: undefined },
        { try: 2, model: 'backup-model', harness: 'third', backup: true },
      ],
      ranOnLoginless: false,
      holds: ['fake.json'],
      suspended: false,
      issues: [],
    });
  });
});

test('with no other backup the run suspends with usage_limit as an alias without backups does, one try, one skip', async () => {
  await withTempRepo(async (repo) => {
    loginlessBackup(repo.dir, false);
    const end = await ran(repo.dir);
    const suspended = readEvents(end.dir).flatMap((event) =>
      event.type === 'run:suspended'
        ? [{ stopReason: event.stopReason, key: 'key' in event ? event.key : undefined }]
        : [],
    );
    expect({
      status: end.status,
      stopReason: end.stopReason,
      suspended,
      skipped: skippedIn(end.dir).map((event) => event.key),
      spec: summarized(end.dir, 'spec#1'),
      issues: issuesOf(end.dir),
    }).toEqual({
      status: 'suspended',
      stopReason: 'usage_limit',
      suspended: [{ stopReason: 'usage_limit', key: 'spec#1' }],
      skipped: ['spec#1'],
      spec: [{ try: 1, model: 'claude-opus-5-5', harness: undefined, backup: undefined }],
      issues: [],
    });
  });
});

test('a resumed run whose call hits the limit again skips the backup with no login and completes on the next one (review R2)', async () => {
  await withTempRepo(async (from) => {
    loginlessBackup(from.dir, true);
    const third = scriptIn(from.dir, 'third.json');
    third['spec#1'] = [{ ...LIMIT, resetsAt: T1 } as ScriptedAnswer];
    writeFileSync(scriptPath(from.dir, 'third.json'), JSON.stringify(third));
    const end = await ran(from.dir);
    expect(end.status).toBe('suspended');
    await withTempRepo(async (repo) => {
      copyRun(from.dir, repo.dir);
      const fresh = scriptIn(repo.dir, 'third.json');
      fresh['spec#1'] = [(scriptIn(repo.dir, 'second.json').spec ?? [])[0]] as ScriptedAnswer[];
      writeFileSync(scriptPath(repo.dir, 'third.json'), JSON.stringify(fresh));
      const first = scriptIn(repo.dir);
      first['spec#1'] = [LIMIT, LIMIT, LIMIT];
      writeHarnessScript(repo.dir, first);
      const resumed = await resumeWorkflow({
        cwd: repo.dir,
        runId: end.runId,
        adapters: await fakeAdapters(repo.dir),
        clock: () => new Date('2100-01-01T00:00:00.000Z'),
      });
      if ('refused' in resumed) throw new Error(resumed.refused);
      expect({
        status: resumed.status,
        skipped: skippedIn(resumed.dir)
          .filter((event) => event.key === 'spec#1')
          .map((event) => [event.key, event.model, event.harness]),
        spec: summarized(resumed.dir, 'spec#1').slice(2),
      }).toEqual({
        status: 'completed',
        skipped: [
          ['spec#1', 'no-login-model', 'second'],
          ['spec#1', 'no-login-model', 'second'],
        ],
        spec: [
          { try: 3, model: 'claude-opus-5-5', harness: undefined, backup: undefined },
          { try: 4, model: 'backup-model', harness: 'third', backup: true },
        ],
      });
    });
  });
});

test('a seeded run whose first model is limited skips the backup with no login and completes on the next one (review R2)', async () => {
  await withTempRepo(async (from) => {
    loginlessBackup(from.dir, true);
    const source = await ran(from.dir);
    releaseHold(machine, 'fake', new Date());
    await withTempRepo(async (repo) => {
      copyRun(from.dir, repo.dir);
      const end = await runSeededWorkflow({
        cwd: repo.dir,
        fromRun: source.runId,
        stage: 'spec',
        adapters: await fakeAdapters(repo.dir),
      });
      if ('refused' in end) throw new Error(end.refused);
      expect({
        skipped: skippedIn(end.dir)
          .filter((event) => event.key === 'spec#1')
          .map((event) => [event.key, event.model, event.harness]),
        spec: summarized(end.dir, 'spec#1'),
      }).toEqual({
        skipped: [['spec#1', 'no-login-model', 'second']],
        spec: [
          { try: 1, model: 'claude-opus-5-5', harness: undefined, backup: undefined },
          { try: 2, model: 'backup-model', harness: 'third', backup: true },
        ],
      });
    });
  });
});

/** The fixture with both aliases backed up on `backup-model` of the same default harness, and spec#1 limited first. */
function sameHarness(repoDir: string, answer: ScriptedAnswer): void {
  const sail = copyFixture(repoDir);
  edit(
    sail,
    'project.yaml',
    'models: { default: claude-sonnet-5, deep: claude-opus-5-5 }',
    'models:\n  default: { model: claude-sonnet-5, backups: [backup-model] }\n  deep: { model: claude-opus-5-5, backups: [backup-model] }',
  );
  const script = scriptIn(repoDir);
  script['spec#1'] = [answer, ...(script['spec#1'] ?? script.spec ?? [])];
  writeHarnessScript(repoDir, script);
}

test('a usage limit that names the model holds only its model key, and the call completes on a backup of the same harness', async () => {
  await withTempRepo(async (repo) => {
    sameHarness(repo.dir, { ...LIMIT, scope: 'model' });
    const end = await ran(repo.dir);
    expect({
      status: end.status,
      spec: summarized(end.dir, 'spec#1').map(({ try: tryNumber, model, harness }) => ({ tryNumber, model, harness })),
      model: readHold(machine, 'fake:claude-opus-5-5'),
      account: readHold(machine, 'fake'),
      issues: issuesOf(end.dir),
    }).toEqual({
      status: 'completed',
      spec: [
        { tryNumber: 1, model: 'claude-opus-5-5', harness: undefined },
        { tryNumber: 2, model: 'backup-model', harness: undefined },
      ],
      model: expect.objectContaining({ model: 'claude-opus-5-5', until: RESETS_AT }),
      account: undefined,
      issues: [],
    });
  });
});

test('a usage limit with no scope holds the whole harness, so a backup on the same harness is not tried and the run suspends', async () => {
  await withTempRepo(async (repo) => {
    sameHarness(repo.dir, LIMIT);
    const end = await ran(repo.dir);
    expect({
      status: end.status,
      stopReason: end.stopReason,
      spec: summarized(end.dir, 'spec#1').length,
      account: readHold(machine, 'fake')?.until,
      model: readHold(machine, 'fake:claude-opus-5-5'),
    }).toEqual({ status: 'suspended', stopReason: 'usage_limit', spec: 1, account: RESETS_AT, model: undefined });
  });
});

/** The fixture backed up on `second`, spec#1's first model limited with `first`, and its backup limited with `backup`. */
async function bothLimited(repoDir: string, first: ScriptedAnswer, backup: ScriptedAnswer) {
  backedUp(repoDir, []);
  const script = scriptIn(repoDir);
  script['spec#1'] = [first, ...(script['spec#1'] ?? script.spec ?? [])];
  writeHarnessScript(repoDir, script);
  const second = scriptIn(repoDir, 'second.json');
  second['spec#1'] = [backup];
  writeFileSync(scriptPath(repoDir, 'second.json'), JSON.stringify(second));
  const end = await ran(repoDir);
  const suspended = readEvents(end.dir).find((event) => event.type === 'run:suspended');
  if (suspended?.type !== 'run:suspended') throw new Error('no run:suspended');
  const { type: _t, seq: _s, ts: _ts, runId: _r, ...rest } = suspended;
  return rest;
}

const ALL_KEYS = ['fake:claude-opus-5-5', 'fake', 'fake:second:backup-model', 'fake:second'];

test("run:suspended names a held model key though the hold that ends first is another target's harness key (review R2)", async () => {
  await withTempRepo(async (repo) => {
    expect(
      await bothLimited(repo.dir, { ...LIMIT, scope: 'model' }, { ...LIMIT, resetsAt: T1 } as ScriptedAnswer),
    ).toEqual({
      stopReason: 'usage_limit',
      key: 'spec#1',
      resetsAt: T1,
      harnessKey: 'fake:second',
      harnessKeys: ALL_KEYS,
    });
  });
});

test('with every target held on its model key, run:suspended names the model key that ends first, its model and every key (review R4)', async () => {
  await withTempRepo(async (repo) => {
    expect(
      await bothLimited(repo.dir, { ...LIMIT, scope: 'model', resetsAt: T1 } as ScriptedAnswer, {
        ...LIMIT,
        scope: 'model',
      }),
    ).toEqual({
      stopReason: 'usage_limit',
      key: 'spec#1',
      resetsAt: T1,
      harnessKey: 'fake:claude-opus-5-5',
      harnessKeys: ALL_KEYS,
      model: 'claude-opus-5-5',
    });
  });
});
