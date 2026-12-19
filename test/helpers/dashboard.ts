// A machine for the dashboard's tests: a temporary SAIL_HOME whose registry holds two clones, `alpha` and `beta`, each
// with an empty `.sail/` and a copy of the golden run in its `.sail-runs/`, plus a directory outside every clone that
// holds a secret, for the escapes to aim at. The entries are written by hand, so the setup doesn't lean on the
// registry module under test.
//
// `seedFixtures()` is the same machine with the dashboard's recorded fixtures instead: alpha holds the golden run and
// FAKE-2 (failed, with a denial), and beta holds FAKE-3 (suspended, with a stage the fixture repository doesn't have)
// and the queue of its watched `ticket-to-pr`. `test/fixtures/dashboard/<repo>/` holds what each clone's `.sail-runs/`
// holds.
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakeTicketSource } from '../../src/adapters/fake/ticket-source';
import { createFakeWorkspace } from '../../src/adapters/fake/workspace';
import type { ResolveClonePorts } from '../../src/dashboard/clone-ports';
import { providerRelay, type ResolvedAdapters } from '../../src/engine/adapters';
import type { ProjectConfig } from '../../src/engine/config';
import type { CodeHost } from '../../src/ports/code-host';
import type { TicketSource } from '../../src/ports/ticket-source';
import { copyGoldenRun, GOLDEN_RUN, GOLDEN_RUN_ID } from './golden-run';

export { GOLDEN_RUN, GOLDEN_RUN_ID };

export const SECRET = 'SECRET-6c1f0e: nothing outside a run directory may be served';

export interface Clone {
  name: string;
  clone: string;
  sailDir: string;
  /** The golden run's copy in this clone. */
  runDir: string;
}

export interface Machine {
  root: string;
  sailHome: string;
  registryDir: string;
  alpha: Clone;
  beta: Clone;
  /** A directory outside every clone: `secret.txt`, and `result.json`, `session.log` and `stdout.log` holding SECRET. */
  outside: string;
  remove(): void;
}

/** Registers a clone named `name` under `root`, with a copy of the golden run, by writing its entry by hand. */
export function addClone(root: string, registryDir: string, name: string): Clone {
  return register(root, registryDir, name, copyGoldenRun);
}

/** Registers a clone named `name` under `root` by writing its entry by hand, after `fill` has put its runs in. */
function register(root: string, registryDir: string, name: string, fill: (clone: string) => string): Clone {
  const clone = join(root, name);
  const sailDir = join(clone, '.sail');
  mkdirSync(sailDir, { recursive: true });
  const runDir = fill(clone);
  mkdirSync(registryDir, { recursive: true });
  const entry = {
    schema: 'sail.registry.v1',
    name,
    remote: `https://example.com/${name}.git`,
    clone,
    sailDir,
    updatedAt: '2026-10-14T09:00:00.000Z',
  };
  writeFileSync(join(registryDir, `${name}.json`), `${JSON.stringify(entry)}\n`);
  return { name, clone, sailDir, runDir };
}

/** A temp root with its SAIL_HOME and the directory outside every clone. */
function machineRoot(): { root: string; sailHome: string; registryDir: string; outside: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sail-dashboard-')));
  const sailHome = join(root, 'sail-home');
  const outside = join(root, 'outside');
  mkdirSync(outside);
  for (const name of ['secret.txt', 'result.json', 'session.log', 'stdout.log']) {
    writeFileSync(join(outside, name), `${SECRET}\n`);
  }
  return { root, sailHome, registryDir: join(sailHome, 'watchers'), outside };
}

export function machine(): Machine {
  const { root, sailHome, registryDir, outside } = machineRoot();
  return {
    root,
    sailHome,
    registryDir,
    alpha: addClone(root, registryDir, 'alpha'),
    beta: addClone(root, registryDir, 'beta'),
    outside,
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** The dashboard's recorded fixtures: what each clone's `.sail-runs/` holds. */
export const DASHBOARD_FIXTURES = join(import.meta.dir, '..', 'fixtures', 'dashboard');

/** PR 404's review run, cut down to the events the run timeline reads (ADW-674). */
export const PR_404_RUN = join(DASHBOARD_FIXTURES, 'timeline', 'pr-404-01M9ZM6RP5TPWF5YMTYWKCMJ3J');
export const FAKE_2_ID = 'FAKE-2-01M36VAD801GH3GKJTE239SCP8';
export const FAKE_3_ID = 'FAKE-3-01M39H4ZW0S46MV303CFX3T4PY';
/** The watched workflow whose queue beta holds. */
export const QUEUE_WORKFLOW = 'ticket-to-pr';
/** The id of the running copy `runningCopy()` makes. */
export const RUNNING_ID = 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD9Z';

/** Copies the recorded `.sail-runs/` of `repo` into `clone`, and gives the run directory of `runId` in it. */
function copyFixture(repo: 'alpha' | 'beta', runId: string) {
  return (clone: string): string => {
    cpSync(join(DASHBOARD_FIXTURES, repo), join(clone, '.sail-runs'), { recursive: true });
    return join(clone, '.sail-runs', runId);
  };
}

/** The clones of the dense fixture, in the order the index lists them. */
export const DENSE_REPOS = ['atlas', 'borealis', 'cirrus', 'delta', 'ember'] as const;

export interface DenseMachine {
  root: string;
  sailHome: string;
  registryDir: string;
  clones: Clone[];
  remove(): void;
}

/** A machine whose registry holds the five clones of `test/fixtures/dashboard/dense/`, each with its recorded `.sail-runs/`. */
export function seedDense(): DenseMachine {
  const { root, sailHome, registryDir } = machineRoot();
  const clones = DENSE_REPOS.map((name) =>
    register(root, registryDir, name, (clone) => {
      cpSync(join(DASHBOARD_FIXTURES, 'dense', name), join(clone, '.sail-runs'), { recursive: true });
      return join(clone, '.sail-runs');
    }),
  );
  return { root, sailHome, registryDir, clones, remove: () => rmSync(root, { recursive: true, force: true }) };
}

/** The ticket of the ticket fixture, and its four runs in the order the ticket view lists them: groom, factory, two reviews. */
export const TICKET_KEY = 'FAKE-7001';
export const TICKET_RUNS = [
  'FAKE-7001-01M7T000TRACK0000000000000',
  'FAKE-7001-01M7T001TRACK0000000000000',
  'pr-71-01M7T002TRACK0000000000000',
  'pr-71-01M7T003TRACK0000000000000',
] as const;

/** A machine whose registry holds one clone, `ticket`, with the four runs of `test/fixtures/dashboard/ticket/` as its `.sail-runs/`. */
export function seedTicket(): DenseMachine {
  const { root, sailHome, registryDir } = machineRoot();
  const clone = register(root, registryDir, 'ticket', (dir) => {
    cpSync(join(DASHBOARD_FIXTURES, 'ticket'), join(dir, '.sail-runs'), { recursive: true });
    return join(dir, '.sail-runs');
  });
  return { root, sailHome, registryDir, clones: [clone], remove: () => rmSync(root, { recursive: true, force: true }) };
}

/** The ticket of the ADW-653 fixture, and its three runs in the order the ticket view lists them: groom, factory, review. */
export const ADW_653_KEY = 'ADW-653';
export const ADW_653_RUNS = [
  'ADW-653-01M9Z0AC11KSH194VR53H063WR',
  'ADW-653-01M9ZJ79JC1KGNRTEP3R19XW60',
  'pr-404-01M9ZM6RP5TPWF5YMTYWKCMJ3J',
] as const;

/** A machine whose registry holds one clone, `sail`, with the three runs of `test/fixtures/dashboard/adw-653/` as its `.sail-runs/`. */
export function seedAdw653(): DenseMachine {
  const { root, sailHome, registryDir } = machineRoot();
  const clone = register(root, registryDir, 'sail', (dir) => {
    cpSync(join(DASHBOARD_FIXTURES, 'adw-653'), join(dir, '.sail-runs'), { recursive: true });
    return join(dir, '.sail-runs');
  });
  return { root, sailHome, registryDir, clones: [clone], remove: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * A machine whose registry holds alpha, with the golden run and FAKE-2, and beta, with FAKE-3 and its queue. alpha's
 * `runDir` is its golden run, and beta's is FAKE-3.
 */
export function seedFixtures(): Machine {
  const { root, sailHome, registryDir, outside } = machineRoot();
  const alpha = register(root, registryDir, 'alpha', (clone) => {
    copyFixture('alpha', FAKE_2_ID)(clone);
    return copyGoldenRun(clone);
  });
  const beta = register(root, registryDir, 'beta', copyFixture('beta', FAKE_3_ID));
  return {
    root,
    sailHome,
    registryDir,
    alpha,
    beta,
    outside,
    remove: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** FAKE-2's run directory in a seeded machine. */
export const fake2Dir = (m: Machine): string => join(m.alpha.clone, '.sail-runs', FAKE_2_ID);

/** beta's queue directory in a seeded machine. */
export const queueDirOf = (m: Machine): string => join(m.beta.clone, '.sail-runs', 'queue', QUEUE_WORKFLOW);

/**
 * A copy of the golden run in alpha that is still running: STATUS `running` and the golden run's first `count` events.
 * `rest` is the lines still to append.
 */
export function runningCopy(m: Machine, count: number): { dir: string; rest: string[] } {
  const dir = copyGoldenRun(m.alpha.clone, { runId: RUNNING_ID, status: 'running\n' });
  const lines = eventLines(dir);
  writeFileSync(
    join(dir, 'events.ndjson'),
    lines
      .slice(0, count)
      .map((line) => `${line}\n`)
      .join(''),
  );
  return { dir, rest: lines.slice(count) };
}

/** The registry entry `addClone()` wrote for `clone`, as the registry reads it. */
export function entryOf(clone: Clone) {
  return {
    schema: 'sail.registry.v1' as const,
    name: clone.name,
    remote: `https://example.com/${clone.name}.git`,
    clone: clone.clone,
    sailDir: clone.sailDir,
    updatedAt: '2026-10-14T09:00:00.000Z',
  };
}

/** A hash of every path, file content, mode and symlink target under `dirs`: what a read must leave as it was. */
export function treeHash(...dirs: string[]): string {
  const hash = createHash('sha256');
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      hash.update(`${path}\0${stat.mode}\0`);
      if (stat.isSymbolicLink()) hash.update(readlinkSync(path));
      else if (stat.isDirectory()) walk(path);
      else hash.update(readFileSync(path));
    }
  };
  for (const dir of dirs) walk(dir);
  return hash.digest('hex');
}

/** The run's events file, as lines. */
export const eventLines = (runDir: string): string[] =>
  readFileSync(join(runDir, 'events.ndjson'), 'utf8').split('\n').slice(0, -1);

/**
 * Appends a call's end to the run's events: a `sail.event.v1` line of `type` with the next `seq`, so `readEvents()`
 * keeps it. `fields` are the payload beside the envelope.
 */
export function appendEvent(runDir: string, type: string, fields: Record<string, unknown>): void {
  const lines = eventLines(runDir);
  const last = JSON.parse(lines.at(-1) ?? '{}');
  const event = { seq: last.seq + 1, ts: '2026-09-25T09:00:30.000Z', type, runId: last.runId, ...fields };
  appendFileSync(join(runDir, 'events.ndjson'), `${JSON.stringify(event)}\n`);
}

/** A stage call's end pointing at `resultPath`, which is what the dashboard follows to a call's files. */
export function appendStageEnd(runDir: string, key: string, resultPath: string): void {
  const [stage = '', call = '1'] = key.split('#');
  appendEvent(runDir, 'stage:end', {
    key,
    stage,
    call: Number(call),
    try: 1,
    outcome: 'done',
    durationMs: 10,
    resultPath,
  });
}

/**
 * The ports of a clone for a stop or a clean: the fake workspace on `leasesDir`, whose `branches()` says what `more`
 * does (neither branch by default, since the fixture clones are no git repositories), and a code host that answers
 * `pullRequestFrom` as `more.codeHost` does (no open pull request by default). The fixture clones hold no git
 * repository to remove from, so a release or a removal only records itself in `more.calls` and removes what it is told
 * exists.
 */
export function fakeClonePorts(
  leasesDir: string,
  more: {
    branches?: { local: boolean; remote: boolean };
    codeHost?: Pick<CodeHost, 'pullRequestFrom'>;
    calls?: string[];
    /** The ticket source a clean resets tickets through: a fake whose tickets FAKE-1 to FAKE-5 are In Progress by default. */
    ticketSource?: TicketSource;
  } = {},
): ResolveClonePorts {
  return async () => {
    const calls = more.calls ?? [];
    const present = more.branches ?? { local: false, remote: false };
    const workspace = {
      ...createFakeWorkspace({ repo: join(leasesDir, 'no-repo'), leasesDir }),
      branches: async () => present,
      release: async (run: { runId: string }) => {
        calls.push(`release ${run.runId}`);
        return { path: '', kept: false, raw: null };
      },
      removeBranch: async (branch: string, where: 'local' | 'remote') => {
        calls.push(`removeBranch ${branch} ${where}`);
        return { removed: present[where] };
      },
      removeRunRef: async (runId: string) => {
        calls.push(`removeRunRef ${runId}`);
        return { removed: true };
      },
    };
    const adapters = { ports: { workspace }, relay: providerRelay() } as unknown as ResolvedAdapters<'workspace'>;
    const codeHost = (more.codeHost ?? { pullRequestFrom: async () => undefined }) as CodeHost;
    let tickets = more.ticketSource;
    const ticketSource = async () => {
      tickets ??= fakeTickets(leasesDir);
      return tickets;
    };
    return { adapters, config: CONFIG, codeHost: async () => codeHost, ticketSource };
  };
}

/** The config the fake clones' ports hand out: enough for a queue command's checks, which read no more of it. */
const CONFIG = { name: 'fake', sail: '*', adapters: {}, models: {}, budgets: {} } as unknown as ProjectConfig;

/** A fake ticket source beside `leasesDir` whose tickets FAKE-1 to FAKE-5 are In Progress, so a clean resets them. */
export function fakeTickets(leasesDir: string): TicketSource {
  const dir = join(leasesDir, '..', 'tickets');
  mkdirSync(dir, { recursive: true });
  const seed = join(dir, 'tickets.json');
  writeFileSync(
    seed,
    JSON.stringify({
      tickets: [1, 2, 3, 4, 5].map((n) => ({
        ticketKey: `FAKE-${n}`,
        title: `Ticket FAKE-${n}`,
        description: '',
        state: { type: 'started', name: 'In Progress' },
        labels: ['sail', 'ticket-to-pr'],
        comments: [],
        links: [],
        attachments: [],
      })),
    }),
  );
  return createFakeTicketSource({ seed, state: join(dir, 'state.json') });
}

/**
 * `m`'s beta entry with a watcher of `pid` in `sailDir`, and a queue stream for ticket-to-pr that adds it, then removes it
 * when `removed`.
 */
export function betaWatcher(m: Machine, watcher: { pid: number; sailDir: string }, removed = false): void {
  const event = (seq: number, type: string) =>
    `${JSON.stringify({ seq, ts: '2026-10-14T09:00:00.000Z', type, workflow: 'ticket-to-pr', pid: watcher.pid, label: 'sail', everyMs: 300000, maxConcurrentRuns: 2 })}\n`;
  const dir = join(m.beta.clone, '.sail-runs', 'queue', 'ticket-to-pr');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'events.ndjson'), event(1, 'watch:added') + (removed ? event(2, 'watch:removed') : ''));
  writeFileSync(
    join(m.registryDir, 'beta.json'),
    `${JSON.stringify({
      ...entryOf(m.beta),
      watcher: {
        ...watcher,
        startedAt: '2026-10-14T09:00:00.000Z',
        ticketSource: 'fake',
        labels: ['sail'],
      },
    })}\n`,
  );
}
