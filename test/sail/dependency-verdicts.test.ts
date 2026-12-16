// sail's own dependency-watch workflow's verdict rules, `.sail/workflows/dependency-watch/verdicts.mjs`: where the
// verdicts file is, reading it as a cache, choosing the fixes one run judges and computing what to remember.
import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const DIR = join(import.meta.dir, '..', '..', '.sail', 'workflows', 'dependency-watch');

interface Fix {
  package: string;
  direct: boolean;
  from: string[];
  via: string[];
  to: string | null;
  severity: string;
  advisories: { package: string; id: string; url: string; title: string; severity: string; range: string }[];
}
interface Verdict {
  package: string;
  advisory: string;
  versions: string[];
  judgedAt: string;
  runId: string;
}
interface Judgment {
  package: string;
  advisory: string;
  reachable: boolean;
  traced: boolean;
  platform: boolean;
  evidence: string;
}
const mod = (await import(join(DIR, 'verdicts.mjs'))) as {
  VERSION: number;
  verdictsFile(configPath: string): string;
  readVerdicts(file: string): { state: 'read' | 'missing' | 'unreadable'; verdicts: Verdict[]; error: string | null };
  writeVerdicts(file: string, verdicts: Verdict[]): void;
  select(
    fixes: Fix[],
    verdicts: Verdict[],
    limits: { maxJudged: number; verdictDays: number; now: number },
  ): { fixes: Fix[]; remembered: string[]; deferred: string[] };
  nextVerdicts(
    verdicts: Verdict[],
    input: { audited: Fix[]; judged: Fix[]; judgments: Judgment[]; now: number; runId: string },
  ): Verdict[];
};

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-16T00:00:00.000Z');

function fix(name: string, severity = 'moderate', direct = false, from = ['1.0.0'], ids = [`GHSA-${name}`]): Fix {
  return {
    package: name,
    direct,
    from,
    via: direct ? [] : ['root'],
    to: '2.0.0',
    severity,
    advisories: ids.map((id) => ({ package: name, id, url: `https://x/${id}`, title: 't', severity, range: '<2.0.0' })),
  };
}
function verdict(name: string, advisory = `GHSA-${name}`, ageDays = 1, versions = ['1.0.0']): Verdict {
  return { package: name, advisory, versions, judgedAt: new Date(NOW - ageDays * DAY).toISOString(), runId: 'old' };
}
const limits = { maxJudged: 5, verdictDays: 30, now: NOW };
const names = (fixes: Fix[]) => fixes.map((f) => f.package);
const tmp = () => mkdtempSync(join(tmpdir(), 'verdicts-'));

test('select leaves out a fix whose every advisory has a fresh entry and lists it under remembered', () => {
  const chosen = mod.select([fix('a')], [verdict('a')], limits);
  expect(names(chosen.fixes)).toEqual([]);
  expect(chosen.remembered).toEqual(['a']);
});

test('select hands over a fix with one advisory remembered and one not', () => {
  const two = fix('a', 'moderate', false, ['1.0.0'], ['GHSA-1', 'GHSA-2']);
  const chosen = mod.select([two], [verdict('a', 'GHSA-1')], limits);
  expect(names(chosen.fixes)).toEqual(['a']);
  expect(chosen.remembered).toEqual([]);
});

test('select treats an entry with other versions as no entry, and compares against the sorted from', () => {
  const chosen = mod.select([fix('a')], [verdict('a', 'GHSA-a', 1, ['0.9.0'])], limits);
  expect(names(chosen.fixes)).toEqual(['a']);
  const sorted = mod.select(
    [fix('b', 'low', false, ['2.0.0', '1.0.0'])],
    [verdict('b', 'GHSA-b', 1, ['1.0.0', '2.0.0'])],
    limits,
  );
  expect(sorted.remembered).toEqual(['b']);
});

test('select treats an entry verdictDays old, or dated after now, as expired and judges it after the unjudged', () => {
  const fixes = [
    fix('old', 'critical'),
    fix('future', 'critical'),
    fix('edge', 'critical'),
    fix('fresh', 'low'),
    fix('new', 'low'),
  ];
  const verdicts = [
    verdict('old', 'GHSA-old', 31),
    verdict('future', 'GHSA-future', -1),
    verdict('edge', 'GHSA-edge', 30),
    verdict('fresh', 'GHSA-fresh', 29),
  ];
  const chosen = mod.select(fixes, verdicts, limits);
  expect(names(chosen.fixes)).toEqual(['new', 'edge', 'future', 'old']);
  expect(chosen.remembered).toEqual(['fresh']);
});

test('select orders by severity, direct before transitive, then name, and defers past maxJudged', () => {
  const fixes = [
    fix('g', 'low'),
    fix('f', 'moderate'),
    fix('e', 'high'),
    fix('d', 'high', true),
    fix('c', 'critical'),
    fix('b', 'moderate', true),
    fix('a', 'moderate', true),
  ];
  const chosen = mod.select(fixes, [], limits);
  expect(names(chosen.fixes)).toEqual(['c', 'd', 'e', 'a', 'b']);
  expect(chosen.deferred).toEqual(['f', 'g']);
});

test('readVerdicts answers missing for no file', () => {
  const read = mod.readVerdicts(join(tmp(), 'nope.json'));
  expect(read.state).toBe('missing');
  expect(read.verdicts).toEqual([]);
});

test('readVerdicts answers unreadable for non-JSON, another version and an entry without judgedAt', () => {
  const dir = tmp();
  const bad = {
    text: 'not json',
    version2: JSON.stringify({ version: 2, verdicts: [] }),
    noDate: JSON.stringify({ version: 1, verdicts: [{ package: 'a', advisory: 'x', versions: [], runId: 'r' }] }),
  };
  for (const [name, text] of Object.entries(bad)) {
    writeFileSync(join(dir, `${name}.json`), text);
    const read = mod.readVerdicts(join(dir, `${name}.json`));
    expect(read.state).toBe('unreadable');
    expect(read.verdicts).toEqual([]);
    expect(read.error).toBeString();
  }
});

test('writeVerdicts then readVerdicts gives back the entries, creating the folder', () => {
  const file = join(tmp(), 'deeper', 'dependency-watch', 'verdicts.json');
  const entries = [verdict('a'), verdict('b')];
  mod.writeVerdicts(file, entries);
  const read = mod.readVerdicts(file);
  expect(read.state).toBe('read');
  expect(read.verdicts).toEqual(entries);
});

test('nextVerdicts records unreachable advisories, replaces, removes reachable, keeps unjudged, drops stale ones', () => {
  const unreach = fix('u', 'low', false, ['3.0.0', '1.0.0'], ['GHSA-u1', 'GHSA-u2']);
  const reach = fix('r');
  const unjudged = fix('j');
  const notHanded = fix('n');
  const gone = fix('gone');
  const audited = [unreach, reach, unjudged, notHanded];
  const verdicts = [
    verdict('u', 'GHSA-u1', 40),
    verdict('r'),
    verdict('j', 'GHSA-j', 5),
    verdict('gone'),
    verdict('n', 'GHSA-n', 3),
  ];
  const ev = (p: string, a: string, reachable: boolean): Judgment => ({
    package: p,
    advisory: a,
    reachable,
    traced: true,
    platform: false,
    evidence: 'e',
  });
  const judgments = [
    ev('u', 'GHSA-u1', false),
    ev('u', 'GHSA-u2', false),
    ev('r', 'GHSA-r', true),
    ev('n', 'GHSA-n', true),
  ];
  const next = mod.nextVerdicts(verdicts, {
    audited,
    judged: [unreach, reach, unjudged],
    judgments,
    now: NOW,
    runId: 'run-9',
  });
  expect(next).toEqual([
    {
      package: 'j',
      advisory: 'GHSA-j',
      versions: ['1.0.0'],
      judgedAt: new Date(NOW - 5 * DAY).toISOString(),
      runId: 'old',
    },
    {
      package: 'n',
      advisory: 'GHSA-n',
      versions: ['1.0.0'],
      judgedAt: new Date(NOW - 3 * DAY).toISOString(),
      runId: 'old',
    },
    {
      package: 'u',
      advisory: 'GHSA-u1',
      versions: ['1.0.0', '3.0.0'],
      judgedAt: new Date(NOW).toISOString(),
      runId: 'run-9',
    },
    {
      package: 'u',
      advisory: 'GHSA-u2',
      versions: ['1.0.0', '3.0.0'],
      judgedAt: new Date(NOW).toISOString(),
      runId: 'run-9',
    },
  ]);
});

test("verdictsFile is the run's clone's for a run's definition copy, else beside the directory holding .sail", () => {
  expect(mod.verdictsFile('/c/.sail-runs/tick-1/definition/.sail/project.yaml')).toBe(
    '/c/.sail-runs/dependency-watch/verdicts.json',
  );
  expect(mod.verdictsFile('/c/.sail/project.yaml')).toBe('/c/.sail-runs/dependency-watch/verdicts.json');
  // A checkout nested in another clone's runs folder, such as a run's workspace, keeps its own cache.
  expect(mod.verdictsFile('/c/.sail-runs/run-1/workspace/.sail/project.yaml')).toBe(
    '/c/.sail-runs/run-1/workspace/.sail-runs/dependency-watch/verdicts.json',
  );
  expect(mod.verdictsFile('/c/.sail-runs/x/other/.sail/project.yaml')).toBe(
    '/c/.sail-runs/x/other/.sail-runs/dependency-watch/verdicts.json',
  );
  expect(mod.VERSION).toBe(1);
});

// --- the uncleared verdict ---

type Tried = { dependency: string; tried: string }[];
const unclearedMod = mod as unknown as {
  rememberUncleared(
    verdicts: (Verdict & { uncleared?: Tried })[],
    input: {
      uncleared: { package: string; advisory: string; versions: string[]; tried: Tried }[];
      cleared: { package: string; id: string }[];
      verdictDays: number;
      now: number;
      runId: string;
    },
  ): { verdicts: (Verdict & { uncleared?: Tried })[]; recorded: string[]; remembered: string[] };
};
const tried = (to = '2.0.0'): Tried => [{ dependency: 'host', tried: to }];
const item = (name: string, to = '2.0.0') => ({
  package: name,
  advisory: `GHSA-${name}`,
  versions: ['1.0.0'],
  tried: tried(to),
});

test('select never reads an uncleared entry as a reach verdict', () => {
  const only = [{ ...verdict('a'), uncleared: tried() }];
  expect(names(mod.select([fix('a')], only, limits).fixes)).toEqual(['a']);
  expect(names(mod.select([fix('a')], [verdict('a')], limits).fixes)).toEqual([]);
});

test('readVerdicts reads a well-formed uncleared and refuses one that is a string', () => {
  const dir = mkdtempSync(join(tmpdir(), 'verdicts-'));
  const write = (uncleared: unknown) => {
    const file = join(dir, 'v.json');
    writeFileSync(file, JSON.stringify({ version: 1, verdicts: [{ ...verdict('a'), uncleared }] }));
    return mod.readVerdicts(file);
  };
  expect(write(tried()).state).toBe('read');
  expect(write('host@2.0.0').state).toBe('unreadable');
  expect(write([{ dependency: 'host' }]).state).toBe('unreadable');
});

test('nextVerdicts keeps an uncleared entry of a package another advisory of which was judged reachable', () => {
  const kept = { ...verdict('p', 'GHSA-uncleared'), uncleared: tried() };
  const judged = fix('p', 'high', false, ['1.0.0'], ['GHSA-p']);
  const audited = [fix('p', 'high', false, ['1.0.0'], ['GHSA-p', 'GHSA-uncleared'])];
  const judgments = [
    { package: 'p', advisory: 'GHSA-p', reachable: true, traced: true, platform: false, evidence: 'e' },
  ];
  const next = mod.nextVerdicts([kept], { audited, judged: [judged], judgments, now: NOW, runId: 'r' });
  expect(next.map((v) => v.advisory)).toEqual(['GHSA-uncleared']);
});

test('rememberUncleared keeps, replaces and drops entries by age, tried version and clearing', () => {
  const old = (name: string, ageDays: number, to = '2.0.0') => ({
    ...verdict(name, `GHSA-${name}`, ageDays),
    uncleared: tried(to),
  });
  const result = unclearedMod.rememberUncleared(
    [old('fresh', 1), old('aged', 31), old('moved', 1, '2.0.0'), old('now-cleared', 1), old('other', 1)],
    {
      uncleared: [item('fresh'), item('aged'), item('moved', '3.0.0'), item('new')],
      cleared: [{ package: 'now-cleared', id: 'GHSA-now-cleared' }],
      verdictDays: 30,
      now: NOW,
      runId: 'run-now',
    },
  );
  expect(result.remembered).toEqual(['fresh']);
  expect(result.recorded).toEqual(['aged', 'moved', 'new']);
  const byName = Object.fromEntries(result.verdicts.map((v) => [v.package, v]));
  expect(Object.keys(byName).sort()).toEqual(['aged', 'fresh', 'moved', 'new', 'other']);
  expect(byName.fresh?.runId).toBe('old');
  expect(byName.aged?.runId).toBe('run-now');
  expect(byName.moved?.uncleared).toEqual(tried('3.0.0'));
  expect(byName.other?.runId).toBe('old');
});
