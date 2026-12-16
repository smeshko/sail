// sail's own dependency-watch workflow's update rules, `.sail/workflows/dependency-watch/updates.mjs`: which direct
// dependencies bring a package in, which of them pin each other, and what a trial update cleared.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..');
const DIR = join(ROOT, '.sail', 'workflows', 'dependency-watch');

const mod = (await import(join(DIR, 'updates.mjs'))) as {
  broughtBy(lock: string): Map<string, string[]>;
  families(lock: string): string[][];
};
const ownLock = readFileSync(join(ROOT, 'bun.lock'), 'utf8');

/** A lock whose root names `roots` and whose packages are the given entries. */
const lockOf = (roots: Record<string, string>, packages: Record<string, unknown>) =>
  JSON.stringify({ lockfileVersion: 1, workspaces: { '': { name: 'demo', dependencies: roots } }, packages });
const entry = (spec: string, deps: Record<string, string> = {}) => [spec, '', { dependencies: deps }, 'sha512-x'];

test('broughtBy names the root that pins a vulnerable version, not the root of a fixed nested copy', () => {
  const lock = lockOf(
    { host: '1.0.0', other: '1.0.0' },
    {
      host: entry('host@1.0.0', { inner: '1.0.0' }),
      other: entry('other@1.0.0', { inner: '2.0.0' }),
      inner: entry('inner@1.0.0'),
      'other/inner': entry('inner@2.0.0'),
    },
  );
  const brought = mod.broughtBy(lock);
  expect(brought.get('inner@1.0.0')).toEqual(['host']);
  expect(brought.get('inner@2.0.0')).toEqual(['other']);
  expect(brought.has('host@1.0.0')).toBe(false);
});

test('broughtBy on the repository lock names pi for cross-spawn and not the claude agent sdk', () => {
  const brought = mod.broughtBy(ownLock);
  expect(brought.get('cross-spawn@7.1.2')).toEqual(['@earendil-works/pi-coding-agent']);
  expect(brought.get('cross-spawn@7.1.1')).toEqual(['@anthropic-ai/claude-agent-sdk']);
});

test('families joins direct dependencies that pin each other at an exact version', () => {
  const lock = lockOf(
    { a: '1.0.0', b: '1.0.0', c: '^1.0.0', d: '1.0.0' },
    {
      a: entry('a@1.0.0', { b: '1.0.0', c: '^1.0.0' }),
      b: entry('b@1.0.0'),
      c: entry('c@1.0.0'),
      d: entry('d@1.0.0'),
    },
  );
  expect(mod.families(lock)).toEqual([['a', 'b'], ['c'], ['d']]);
});

test('families on the repository lock joins the two pi packages and leaves zod alone', () => {
  const found = mod.families(ownLock);
  expect(found).toContainEqual(['@earendil-works/pi-ai', '@earendil-works/pi-coding-agent']);
  expect(found).toContainEqual(['zod']);
});

// --- trial update rules ---

interface Adv {
  package: string;
  id: string;
  url: string;
  title: string;
  severity: string;
  range: string;
}
interface Group {
  dependencies: { name: string; from: string; to: string | null }[];
  tried: boolean;
  error: string | null;
  cleared: Adv[];
  added: Adv[];
}
interface FixOf {
  package: string;
  direct: boolean;
  from: string[];
  via: string[];
  to: string | null;
  severity: string;
  advisories: Adv[];
}
const rules = mod as unknown as {
  groupsOf(fixes: FixOf[], lock: string): { key: string; dependencies: { name: string; from: string }[] }[];
  trialOutcome(
    group: { key: string; dependencies: { name: string; from: string }[] },
    reported: Adv[],
    read: { versions: Record<string, string>; advisories: Adv[] } | { error: string },
  ): Group;
  narrow(
    fixes: FixOf[],
    groups: Group[],
  ): {
    fixes: FixOf[];
    uncleared: {
      package: string;
      advisory: string;
      versions: string[];
      tried: { dependency: string; tried: string | null }[];
    }[];
    untried: string[];
  };
};
const adv = (pkg: string, id: string, severity = 'high'): Adv => ({
  package: pkg,
  id,
  url: `https://github.com/advisories/${id}`,
  title: id,
  severity,
  range: '<2.0.0',
});
const fixOf = (pkg: string, ids: string[], via: string[], severity = 'high'): FixOf => ({
  package: pkg,
  direct: via.length === 0,
  from: ['1.0.0'],
  via,
  to: '2.0.0',
  severity,
  advisories: ids.map((id) => adv(pkg, id, severity)),
});
const group = { key: 'host', dependencies: [{ name: 'host', from: '1.0.0' }] };

test('groupsOf gives one group per family that holds a dependency some fix is brought in by', () => {
  const lock = lockOf(
    { a: '1.0.0', b: '1.0.0', z: '1.0.0' },
    { a: entry('a@1.0.0', { b: '1.0.0' }), b: entry('b@1.0.0'), z: entry('z@1.0.0') },
  );
  const groups = rules.groupsOf([fixOf('inner', ['GHSA-i'], ['b'])], lock);
  expect(groups).toEqual([
    {
      key: 'a,b',
      dependencies: [
        { name: 'a', from: '1.0.0' },
        { name: 'b', from: '1.0.0' },
      ],
    },
  ]);
  expect(rules.groupsOf([fixOf('direct', ['GHSA-d'], [])], lock)).toEqual([]);
});

test('trialOutcome names what the second audit cleared and added', () => {
  const reported = ['1', '2', '3', '4', '5'].map((n) => adv('inner', `GHSA-${n}`));
  const second = [adv('inner', 'GHSA-4'), adv('inner', 'GHSA-5'), adv('other', 'GHSA-new')];
  const outcome = rules.trialOutcome(group, reported, { versions: { host: '2.0.0' }, advisories: second });
  expect(outcome.tried).toBe(true);
  expect(outcome.dependencies).toEqual([{ name: 'host', from: '1.0.0', to: '2.0.0' }]);
  expect(outcome.cleared.map((a) => a.id)).toEqual(['GHSA-1', 'GHSA-2', 'GHSA-3']);
  expect(outcome.added.map((a) => a.id)).toEqual(['GHSA-new']);
  const failed = rules.trialOutcome(group, reported, { error: 'bun add failed' });
  expect(failed).toEqual({
    dependencies: [{ name: 'host', from: '1.0.0', to: null }],
    tried: false,
    error: 'bun add failed',
    cleared: [],
    added: [],
  });
});

test('narrow keeps the cleared advisories and lists the rest uncleared or untried', () => {
  const inner = fixOf('inner', ['GHSA-1', 'GHSA-2'], ['host'], 'critical');
  inner.advisories = [adv('inner', 'GHSA-1', 'critical'), adv('inner', 'GHSA-2', 'low')];
  const fixes = [inner, fixOf('lone', ['GHSA-l'], ['host']), fixOf('direct', ['GHSA-d'], [])];
  const tried = rules.trialOutcome(group, inner.advisories, {
    versions: { host: '2.0.0' },
    advisories: [adv('inner', 'GHSA-2', 'low'), adv('lone', 'GHSA-l')],
  });
  const narrowed = rules.narrow(fixes, [tried]);
  expect(narrowed.fixes.map((f) => [f.package, f.advisories.map((a) => a.id), f.severity])).toEqual([
    ['inner', ['GHSA-1'], 'critical'],
    ['direct', ['GHSA-d'], 'high'],
  ]);
  expect(narrowed.uncleared).toEqual([
    { package: 'inner', advisory: 'GHSA-2', versions: ['1.0.0'], tried: [{ dependency: 'host', tried: '2.0.0' }] },
    { package: 'lone', advisory: 'GHSA-l', versions: ['1.0.0'], tried: [{ dependency: 'host', tried: '2.0.0' }] },
  ]);
  const failed = rules.trialOutcome(group, [], { error: 'no registry' });
  expect(rules.narrow([inner], [failed])).toEqual({ fixes: [], uncleared: [], untried: ['inner'] });
});

// --- subjects and a family's ticket ---

interface Judgment {
  package: string;
  advisory: string;
  reachable: boolean;
  traced: boolean;
  platform: boolean;
  evidence: string;
}
interface Subject {
  kind: 'package' | 'dependency';
  fix?: FixOf;
  group?: Group;
  fixes?: FixOf[];
}
const tickets = mod as unknown as {
  subjects(
    fixes: FixOf[],
    judgments: Judgment[],
    groups: Group[],
    max: number,
  ): { file: Subject[]; waiting: FixOf[]; unreachable: FixOf[]; unjudged: FixOf[] };
  groupTicketOf(
    group: Group,
    fixes: FixOf[],
    judgments: Judgment[],
    runId: string,
  ): { title: string; description: string; labels: string[] };
};
const judge = (fixes: FixOf[], reachable = true): Judgment[] =>
  fixes.flatMap((f) =>
    f.advisories.map((a) => ({
      package: f.package,
      advisory: a.id,
      reachable,
      traced: true,
      platform: false,
      evidence: `${f.package} is imported`,
    })),
  );
const tryGroup = (name: string, fixes: FixOf[], to = '2.0.0'): Group => ({
  dependencies: [{ name, from: '1.0.0', to }],
  tried: true,
  error: null,
  cleared: fixes.flatMap((f) => f.advisories),
  added: [],
});

test('subjects counts a family as one ticket against the cap', () => {
  const a1 = fixOf('a-inner', ['GHSA-a1'], ['a'], 'critical');
  const a2 = fixOf('a-other', ['GHSA-a2'], ['a'], 'high');
  const b1 = fixOf('b-inner', ['GHSA-b1'], ['b'], 'high');
  const lone = fixOf('lone', ['GHSA-l'], [], 'low');
  const fixes = [a1, a2, b1, lone];
  const result = tickets.subjects(fixes, judge(fixes), [tryGroup('a', [a1, a2]), tryGroup('b', [b1])], 2);
  expect(result.file.map((s) => [s.kind, s.group?.dependencies[0]?.name ?? s.fix?.package])).toEqual([
    ['dependency', 'a'],
    ['dependency', 'b'],
  ]);
  expect(result.waiting.map((f) => f.package)).toEqual(['lone']);
});

test('subjects files a family with a reachable member only, and an unreachable-only family files nothing', () => {
  const reachable = fixOf('r', ['GHSA-r'], ['a']);
  const hidden = fixOf('h', ['GHSA-h'], ['a']);
  const judgments = [...judge([reachable]), ...judge([hidden], false)];
  const both = tickets.subjects([reachable, hidden], judgments, [tryGroup('a', [reachable, hidden])], 2);
  expect(both.file).toHaveLength(1);
  expect(both.file[0]?.fixes?.map((f) => f.package)).toEqual(['r', 'h']);
  const none = tickets.subjects([hidden], judge([hidden], false), [tryGroup('a', [hidden])], 2);
  expect(none.file).toEqual([]);
  expect(none.unreachable.map((f) => f.package)).toEqual(['h']);
});

test('groupTicketOf names the updates, the advisories cleared and added, and why sail reaches them', () => {
  const inner = fixOf('inner', ['GHSA-1'], ['host']);
  const group: Group = { ...tryGroup('host', [inner]), added: [adv('newcomer', 'GHSA-new')] };
  const judgments = [{ ...judge([inner])[0], traced: false } as Judgment];
  const ticket = tickets.groupTicketOf(group, [inner], judgments, 'RUN-1');
  expect(ticket.title).toBe('Update host from 1.0.0 to 2.0.0');
  expect(ticket.labels).toEqual(['bug', 'core', 'groom']);
  expect(ticket.description).toContain('## Clears\n\n- `inner` GHSA-1 (high)');
  expect(ticket.description).toContain('## Added by the update\n\n- `newcomer` GHSA-new');
  expect(ticket.description).toContain('`inner` GHSA-1: inner is imported (not traced, so treated as reachable)');
  expect(ticket.description).toContain('RUN-1');
});

test('subjects folds a direct fix its own family update cleared into that family, filing one ticket', () => {
  const own = fixOf('host', ['GHSA-own'], []);
  const inner = fixOf('inner', ['GHSA-in'], ['host']);
  const lone = fixOf('lone', ['GHSA-l'], [], 'low');
  const fixes = [own, inner, lone];
  const result = tickets.subjects(fixes, judge(fixes), [tryGroup('host', [own, inner])], 2);
  expect(result.file.map((s) => [s.kind, s.group?.dependencies[0]?.name ?? s.fix?.package])).toEqual([
    ['dependency', 'host'],
    ['package', 'lone'],
  ]);
  expect(result.file[0]?.fixes?.map((f) => f.package)).toEqual(['host', 'inner']);
  expect(result.waiting).toEqual([]);
});

// --- families tried together ---

const together = mod as unknown as {
  togetherOf(fixes: FixOf[], outcomes: Group[]): { key: string; dependencies: { name: string; from: string }[] }[];
  trialOutcome(
    group: { key: string; dependencies: { name: string; from: string }[] },
    reported: Adv[],
    read: { versions: Record<string, string>; advisories: Adv[] } | { error: string },
    except?: Adv[],
  ): Group;
};
const single = (name: string, cleared: Adv[] = [], tried = true): Group => ({
  dependencies: [{ name, from: '1.0.0', to: tried ? '2.0.0' : null }],
  tried,
  error: tried ? null : 'failed',
  cleared,
  added: [],
});
const left = single('left');
const right = single('right');
const both = (cleared: Adv[], tried = true): Group => ({
  dependencies: [
    { name: 'left', from: '1.0.0', to: tried ? '2.0.0' : null },
    { name: 'right', from: '1.0.0', to: tried ? '2.0.0' : null },
  ],
  tried,
  error: tried ? null : 'failed',
  cleared,
  added: [],
});

test('togetherOf names the families an advisory is brought in by, when each alone left it', () => {
  const inner = fixOf('inner', ['GHSA-1'], ['left', 'right']);
  expect(together.togetherOf([inner], [left, right])).toEqual([
    {
      key: 'left,right',
      dependencies: [
        { name: 'left', from: '1.0.0' },
        { name: 'right', from: '1.0.0' },
      ],
    },
  ]);
});

test('togetherOf names nothing when one family cleared it, one was not tried, or the fix has one family', () => {
  const inner = fixOf('inner', ['GHSA-1'], ['left', 'right']);
  expect(together.togetherOf([inner], [single('left', inner.advisories), right])).toEqual([]);
  expect(together.togetherOf([inner], [left, single('right', [], false)])).toEqual([]);
  expect(together.togetherOf([fixOf('inner', ['GHSA-1'], ['left'])], [left, right])).toEqual([]);
});

test('togetherOf gives one group for two fixes of the same families, and one of all three for three families', () => {
  const a = fixOf('a', ['GHSA-a'], ['left', 'right']);
  const b = fixOf('b', ['GHSA-b'], ['right', 'left']);
  expect(together.togetherOf([a, b], [left, right]).map((g) => g.key)).toEqual(['left,right']);
  const three = fixOf('c', ['GHSA-c'], ['left', 'middle', 'right']);
  const groups = together.togetherOf([three], [left, single('middle'), right]);
  expect(groups.map((g) => g.key)).toEqual(['left,middle,right']);
  expect(groups[0]?.dependencies.map((d) => d.name)).toEqual(['left', 'middle', 'right']);
});

test("trialOutcome's except leaves those advisories out of cleared and keeps added", () => {
  const reported = [adv('inner', 'GHSA-1'), adv('inner', 'GHSA-2')];
  const read = { versions: { host: '2.0.0' }, advisories: [adv('newcomer', 'GHSA-new')] };
  const plain = rules.trialOutcome(group, reported, read);
  const except = together.trialOutcome(group, reported, read, [adv('inner', 'GHSA-1')]);
  expect(plain.cleared.map((a) => a.id)).toEqual(['GHSA-1', 'GHSA-2']);
  expect(except.cleared.map((a) => a.id)).toEqual(['GHSA-2']);
  expect(except.added).toEqual(plain.added);
});

test('narrow with a combined outcome keeps what it cleared, and says uncleared or untried otherwise', () => {
  const inner = fixOf('inner', ['GHSA-1'], ['left', 'right']);
  const cleared = rules.narrow([inner], [left, right, both(inner.advisories)]);
  expect(cleared.fixes.map((f) => f.package)).toEqual(['inner']);
  expect(cleared.uncleared).toEqual([]);
  const kept = rules.narrow([inner], [left, right, both([])]);
  expect(kept.fixes).toEqual([]);
  expect(kept.uncleared[0]?.tried).toEqual([
    { dependency: 'left', tried: '2.0.0' },
    { dependency: 'right', tried: '2.0.0' },
  ]);
  expect(rules.narrow([inner], [left, right, both([], false)])).toEqual({
    fixes: [],
    uncleared: [],
    untried: ['inner'],
  });
});

test('subjects with a combined group files one dependency subject titled for both families', () => {
  const inner = fixOf('inner', ['GHSA-1'], ['left', 'right']);
  const combined = both(inner.advisories);
  const result = tickets.subjects([inner], judge([inner]), [left, right, combined], 2);
  expect(result.file.map((s) => [s.kind, s.group?.dependencies.map((d) => d.name)])).toEqual([
    ['dependency', ['left', 'right']],
  ]);
  const ticket = tickets.groupTicketOf(combined, [inner], judge([inner]), 'RUN-1');
  expect(ticket.title).toBe('Update left from 1.0.0 to 2.0.0 and right from 1.0.0 to 2.0.0');
});
