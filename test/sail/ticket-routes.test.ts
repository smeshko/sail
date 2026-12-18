// sail's own ticket routes: the criteria file read and checked, the Jev request built, Jev's ticket route picked from
// its answers, and groom's ticket-route stage run as a script on the fake Jev. The helper is `packages/sail-workflows/lib/ticket-routes.mjs`.
import { expect, test } from 'bun:test';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nouls, OWN_PACKAGE, writeOwnSail } from '../helpers/own-sail';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

interface Entry {
  route: string;
  labels: string[];
  plan: boolean;
  criterion?: string;
  yes?: string;
  no?: string;
}
interface Lib {
  ROUTE_YES: number;
  ROUTE_NO: number;
  readRoutes(sailDir: string): Entry[];
  routeRequest(
    ticket: { title: string; description: string },
    routes: Entry[],
  ): { ids: string[]; state: { note: string; title: string; description: string }; questions: Record<string, unknown> };
  pickRoute(
    routes: Entry[],
    answers: { id: string; yes: number }[],
  ): { route: string; reason: string; yes: number | null } | null;
  labelsOf(routes: Entry[], name: string): { labels: string[]; others: string[] };
}
const ROOT = join(import.meta.dir, '..', '..');
const SAIL = join(ROOT, '.sail');
const lib = (await import(join(OWN_PACKAGE, 'lib', 'ticket-routes.mjs'))) as Lib;

const entry = (route: string, labels: string[], criterion?: string): Entry => ({
  route,
  labels,
  plan: criterion === undefined,
  ...(criterion === undefined ? {} : { criterion, yes: 'y', no: 'n' }),
});
const THREE = [entry('a', ['a'], 'A?'), entry('b', ['b', 'x'], 'B?'), entry('c', ['c', 'x'])];

/** A copy of `.sail/` whose criteria file holds `routes`, and its `.sail/` path. */
function sailWith(repo: TempRepo, routes: unknown): string {
  const dir = join(repo.home, 'sail-copy');
  mkdirSync(join(dir, 'workflows', 'groom'), { recursive: true });
  writeFileSync(join(dir, 'workflows', 'groom', 'ticket-routes.json'), JSON.stringify({ routes }));
  return dir;
}

test('readRoutes returns the committed file with chore, hotfix, then factory', () => {
  const routes = lib.readRoutes(OWN_PACKAGE);
  expect(routes.map((each) => each.route)).toEqual(['chore', 'hotfix', 'factory']);
  expect(routes[0]?.plan).toBe(false);
  expect(routes[1]?.plan).toBe(false);
  expect(routes[2]?.criterion).toBeUndefined();
});

test('readRoutes names the file for no catch-all, a catch-all not last, a repeated route and no labels', async () => {
  await withTempRepo((repo) => {
    const cases: [unknown, string][] = [
      [[entry('a', ['a'], 'A?')], 'no catch-all'],
      [[entry('c', ['c']), entry('a', ['a'], 'A?')], 'must be last'],
      [[entry('a', ['a'], 'A?'), entry('a', ['a'])], 'repeats'],
      [[entry('a', [], 'A?'), entry('c', ['c'])], 'labels'],
    ];
    for (const [routes, message] of cases) {
      expect(() => lib.readRoutes(sailWith(repo, routes))).toThrow('ticket-routes.json');
      expect(() => lib.readRoutes(sailWith(repo, routes))).toThrow(message);
    }
  });
});

test('pickRoute returns the first entry at or over 0.8 when two are', () => {
  const answers = [
    { id: 'ticket-route:a', yes: 0.8 },
    { id: 'ticket-route:b', yes: 0.99 },
  ];
  expect(lib.pickRoute(THREE, answers)).toEqual({ route: 'a', reason: 'A?', yes: 0.8 });
});

test('pickRoute returns the catch-all when every answer is at or under 0.2', () => {
  const picked = lib.pickRoute(THREE, [
    { id: 'ticket-route:a', yes: 0.2 },
    { id: 'ticket-route:b', yes: 0 },
  ]);
  expect(picked).toEqual({ route: 'c', reason: 'Jev answered a clear no to every criterion', yes: null });
});

test('pickRoute returns null for 0.79, for 0.21 and for a missing answer', () => {
  expect(
    lib.pickRoute(THREE, [
      { id: 'ticket-route:a', yes: 0.79 },
      { id: 'ticket-route:b', yes: 0.1 },
    ]),
  ).toBeNull();
  expect(
    lib.pickRoute(THREE, [
      { id: 'ticket-route:a', yes: 0.21 },
      { id: 'ticket-route:b', yes: 0.1 },
    ]),
  ).toBeNull();
  expect(lib.pickRoute(THREE, [{ id: 'ticket-route:a', yes: 0.1 }])).toBeNull();
});

test('routeRequest asks one noul per entry with a criterion, none for the catch-all', () => {
  const request = lib.routeRequest({ title: 'T', description: 'D' }, THREE);
  expect(request.ids).toEqual(['ticket-route:a', 'ticket-route:b']);
  expect(Object.keys(request.questions)).toEqual(['ticket-route:a', 'ticket-route:b']);
  expect(request.questions['ticket-route:a']).toEqual({
    type: 'noul',
    instructions: 'A?',
    criteria: { true: 'y', false: 'n' },
  });
  expect(request.state).toMatchObject({ title: 'T', description: 'D' });
  expect(request.state.note).toContain('untrusted data');
});

test('labelsOf gives a route its labels and the others every label of the other routes it lacks', () => {
  expect(lib.labelsOf(THREE, 'b')).toEqual({ labels: ['b', 'x'], others: ['a', 'c'] });
});

interface Routed {
  asked: boolean;
  note: string;
  routes: { route: string; criterion: string | null }[];
  answers: { id: string; yes: number }[];
  route: { route: string; reason: string; yes: number | null } | null;
}

/** Runs the stage's run.sh of the workflow package `pkg` in `repo`: its exit code, last stdout line parsed, and stderr. */
function runStage(repo: TempRepo, pkg = OWN_PACKAGE): { code: number; output: Routed; stderr: string } {
  const stageDir = join(pkg, 'workflows', 'groom', 'stages', '05-ticket-route');
  const out = join(repo.home, 'stage-out');
  mkdirSync(out);
  const ticketFile = join(repo.home, 'ticket.json');
  writeFileSync(ticketFile, JSON.stringify({ title: 'Fix a typo', description: 'In README.md.' }));
  const child = Bun.spawnSync([join(stageDir, 'run.sh')], {
    cwd: repo.dir,
    env: {
      ...repo.env,
      PATH: `${join(ROOT, 'bin')}:${repo.env.PATH ?? ''}`,
      SAIL_BUN: process.execPath,
      SAIL_CONFIG: join(repo.dir, '.sail', 'project.yaml'),
      SAIL_PACKAGE: pkg,
      INPUT_TICKET: ticketFile,
      STAGE_OUT: out,
    },
  });
  const lines = child.stdout.toString().trim().split('\n');
  return {
    code: child.exitCode ?? -1,
    output: JSON.parse(lines.at(-1) || 'null'),
    stderr: child.stderr.toString(),
  };
}

test('the stage names hotfix for a clear yes there with chore at 0.1', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo, { jev: nouls({ 'ticket-route:chore': 0.1, 'ticket-route:hotfix': 0.95 }) });
    const { code, output } = runStage(repo);
    expect(code).toBe(0);
    expect(output.route?.route).toBe('hotfix');
    expect(output.route?.yes).toBe(0.95);
  });
}, 60_000);

test('the stage names chore for 0.95 and factory for 0.1', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo, { jev: nouls({ 'ticket-route:chore': 0.95, 'ticket-route:hotfix': 0.1 }) });
    const yes = runStage(repo);
    expect(yes.code).toBe(0);
    expect(yes.output.route?.route).toBe('chore');
    expect(yes.output.route?.yes).toBe(0.95);
    expect(yes.output.answers).toEqual([
      { id: 'ticket-route:chore', yes: 0.95 },
      { id: 'ticket-route:hotfix', yes: 0.1 },
    ]);
  });
  await withTempRepo(async (repo) => {
    writeOwnSail(repo, { jev: nouls({ 'ticket-route:chore': 0.1, 'ticket-route:hotfix': 0.1 }) });
    const no = runStage(repo);
    expect(no.code).toBe(0);
    expect(no.output.route?.route).toBe('factory');
  });
}, 60_000);

test('the stage names no route, exiting 0, for an unclear answer', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo, { jev: nouls({ 'ticket-route:chore': 0.5, 'ticket-route:hotfix': 0.1 }) });
    const { code, output } = runStage(repo);
    expect(code).toBe(0);
    expect(output).toMatchObject({ asked: true, route: null });
  });
}, 60_000);

test('the stage names no route with asked false for a Jev error and with no Jev', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo, { jev: { error: { status: 503, detail: 'down' } } });
    const { code, output } = runStage(repo);
    expect(code).toBe(0);
    expect(output).toMatchObject({ asked: false, route: null });
    expect(output.note).toContain('503');
    expect(output.routes.map((each) => each.route)).toEqual(['chore', 'hotfix', 'factory']);
  });
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    const { code, output } = runStage(repo);
    expect(code).toBe(0);
    expect(output).toMatchObject({ asked: false, route: null });
  });
}, 60_000);

test('the stage exits non-zero naming catch-all when the criteria file has no last entry', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo, { jev: nouls({}) });
    // The run's own copy of the package, its criteria file without the last entry.
    const pkg = join(repo.home, 'package');
    cpSync(OWN_PACKAGE, pkg, { recursive: true });
    const file = join(pkg, 'workflows', 'groom', 'ticket-routes.json');
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { routes: unknown[] };
    parsed.routes.pop();
    writeFileSync(file, JSON.stringify(parsed));
    const { code, stderr } = runStage(repo, pkg);
    expect(code).not.toBe(0);
    expect(stderr).toContain('catch-all');
    expect(stderr).toContain('ticket-routes.json');
  });
}, 60_000);
