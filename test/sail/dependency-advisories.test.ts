// sail's own dependency-watch workflow's pure rules, `.sail/workflows/dependency-watch/advisories.mjs`: reading
// `bun audit --json` and `bun.lock` into fixes, which advisories a ticket names, which fixes to file, and a ticket's text.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..');
const DIR = join(ROOT, '.sail', 'workflows', 'dependency-watch');
const FAKE = join(ROOT, '.sail', 'fake', 'dependency-watch');

interface Advisory {
  package: string;
  id: string;
  url: string;
  title: string;
  severity: string;
  range: string;
}
interface Fix {
  package: string;
  direct: boolean;
  from: string[];
  via: string[];
  to: string | null;
  severity: string;
  advisories: Advisory[];
}
const mod = (await import(join(DIR, 'advisories.mjs'))) as {
  readAudit(stdout: string): { reached: true; advisories: Advisory[] } | { reached: false; error: string };
  installedVersions(lock: string): Record<string, string[]>;
  directNames(lock: string): string[];
  ticketedAdvisories(
    advisories: Advisory[],
    tickets: { title?: string | null; description?: string | null }[],
  ): Advisory[];
  fixesOf(advisories: Advisory[], lock: string): Fix[];
  pick(
    fixes: Fix[],
    judgments: {
      package: string;
      advisory: string;
      reachable: boolean;
      traced: boolean;
      platform: boolean;
      evidence: string;
    }[],
    max: number,
  ): { file: Fix[]; waiting: Fix[]; unreachable: Fix[]; unjudged: Fix[] };
  reaches(judgment: { reachable: boolean; traced: boolean; platform: boolean }): boolean;
  evidenceLine(advisory: { id: string }, judgment?: { evidence: string; traced: boolean; platform: boolean }): string;
  ticketOf(fix: Fix, evidence: string, runId: string): { title: string; description: string; labels: string[] };
};
const audit = readFileSync(join(FAKE, 'audit.json'), 'utf8');
const lock = readFileSync(join(FAKE, 'lock.jsonc'), 'utf8');

const adv = (pkg: string, id: string, severity: string, range: string): Advisory => ({
  package: pkg,
  id,
  url: `https://github.com/advisories/${id}`,
  title: `${pkg} ${id}`,
  severity,
  range,
});
const fix = (pkg: string, severity: string, id = `GHSA-${pkg}`): Fix => ({
  package: pkg,
  direct: true,
  from: ['1.0.0'],
  via: [],
  to: '2.0.0',
  severity,
  advisories: [adv(pkg, id, severity, '<2.0.0')],
});

test('readAudit on the recorded file returns its advisories with GHSA ids', () => {
  const read = mod.readAudit(audit);
  expect(read.reached).toBe(true);
  if (!read.reached) return;
  expect(read.advisories.map((a) => [a.package, a.id, a.severity, a.range])).toEqual([
    ['cross-spawn', 'GHSA-ghv9-86vm-4v8m', 'critical', '>=7.0.0 <7.1.0'],
    ['minimatch', 'GHSA-g3hv-75wg-m249', 'moderate', '>=7.0.0 <11.0.1'],
  ]);
});

test('readAudit on {} returns no advisory and reached true', () => {
  expect(mod.readAudit('{}')).toEqual({ reached: true, advisories: [] });
});

test('readAudit on non-JSON text or a JSON array returns reached false with an error', () => {
  for (const text of ['error: could not reach the registry', '[]', '', '{"a":3}']) {
    const read = mod.readAudit(text);
    expect(read.reached).toBe(false);
    if (!read.reached) expect(read.error.length).toBeGreaterThan(0);
  }
});

test('fixesOf gives one fix per package with the pinned version as from and the range upper bound as to', () => {
  const read = mod.readAudit(audit);
  if (!read.reached) throw new Error('not reached');
  const fixes = mod.fixesOf(read.advisories, lock);
  expect(fixes.map((f) => [f.package, f.from, f.to, f.direct, f.severity])).toEqual([
    ['cross-spawn', ['7.0.3'], '7.1.0', true, 'critical'],
    ['minimatch', ['9.0.5'], '11.0.1', true, 'moderate'],
  ]);
});

test('fixesOf gives to null for a range with no upper bound', () => {
  const fixes = mod.fixesOf([adv('cross-spawn', 'GHSA-a', 'high', '>=7.0.0')], lock);
  expect(fixes[0]?.to).toBeNull();
  expect(fixes[0]?.from).toEqual(['7.0.3']);
});

test('fixesOf joins two advisories of one package into one fix with the higher to', () => {
  const fixes = mod.fixesOf(
    [adv('cross-spawn', 'GHSA-a', 'high', '<7.1.0'), adv('cross-spawn', 'GHSA-b', 'critical', '<7.2.0')],
    lock,
  );
  expect(fixes).toHaveLength(1);
  expect(fixes[0]?.to).toBe('7.2.0');
  expect(fixes[0]?.severity).toBe('critical');
  expect(fixes[0]?.advisories.map((a) => a.id)).toEqual(['GHSA-a', 'GHSA-b']);
});

test('installedVersions on the repository own bun.lock gives zod the version package.json pins', () => {
  const pinned = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).dependencies.zod as string).replace(
    /^[\^~]/,
    '',
  );
  const versions = mod.installedVersions(readFileSync(join(ROOT, 'bun.lock'), 'utf8'));
  expect(versions.zod).toHaveLength(1);
  expect(versions.zod?.[0]?.startsWith(pinned.split('.').slice(0, 2).join('.'))).toBe(true);
});

test('installedVersions lists the versions of a nested second copy of a package', () => {
  const text = `{"packages":{"a":["a@1.0.0","",{}],"x/a":["a@2.0.0","",{}],"@s/b":["@s/b@3.0.0","",{}]}}`;
  expect(mod.installedVersions(text)).toEqual({ a: ['1.0.0', '2.0.0'], '@s/b': ['3.0.0'] });
});

test('directNames reads the dependency blocks of the root workspace', () => {
  expect(mod.directNames(lock).sort()).toEqual(['cross-spawn', 'minimatch']);
});

test('ticketedAdvisories finds an id in a ticket naming its package, not an id that is only a prefix of another', () => {
  const a = adv('p', 'GHSA-aaaa-bbbb-cccc', 'high', '<2.0.0');
  const b = adv('p', 'GHSA-aaaa-bbbb-ccc', 'high', '<2.0.0');
  expect(
    mod.ticketedAdvisories(
      [a, b],
      [{ description: 'Update p: GHSA-aaaa-bbbb-cccc (canceled)' }, { description: null }],
    ),
  ).toEqual([a]);
  expect(mod.ticketedAdvisories([b], [{ description: 'p GHSA-aaaa-bbbb-cccc' }])).toEqual([]);
});

test('ticketedAdvisories does not count one package ticketed for a ticket about another package with the same id', () => {
  const shared = 'GHSA-aaaa-bbbb-cccc';
  const a = adv('alpha', shared, 'high', '<2.0.0');
  const b = adv('beta', shared, 'high', '<2.0.0');
  const ticket = { title: 'Update alpha from 1.0.0 to 2.0.0', description: `- Package: \`alpha\`\n- ${shared}` };
  expect(mod.ticketedAdvisories([a, b], [ticket])).toEqual([a]);
  expect(mod.ticketedAdvisories([adv('alpha-x', shared, 'high', '<2.0.0')], [ticket])).toEqual([]);
});

test('an advisory with no url is no advisory: readAudit leaves it out and an empty id matches no ticket', () => {
  const read = mod.readAudit(
    JSON.stringify({ p: [{ title: 'no url', severity: 'high', vulnerable_versions: '<2.0.0' }] }),
  );
  expect(read).toEqual({ reached: true, advisories: [] });
  expect(mod.ticketedAdvisories([adv('p', '', 'high', '<2.0.0')], [{ description: '' }, { description: 'p' }])).toEqual(
    [],
  );
});

test('pick files the worst severity first, at most max, and waits the rest', () => {
  const fixes = [fix('d', 'low'), fix('c', 'moderate'), fix('b', 'high'), fix('a', 'critical')];
  const judgments = fixes.flatMap((f) =>
    f.advisories.map((a) => ({
      package: f.package,
      advisory: a.id,
      reachable: true,
      traced: true,
      platform: false,
      evidence: 'e',
    })),
  );
  const picked = mod.pick(fixes, judgments, 2);
  expect(picked.file.map((f) => f.package)).toEqual(['a', 'b']);
  expect(picked.waiting.map((f) => f.package)).toEqual(['c', 'd']);
});

test('pick puts a fix with every advisory unreachable in unreachable and one with an unjudged advisory in unjudged', () => {
  const fixes = [fix('a', 'high'), fix('b', 'high'), fix('c', 'high')];
  const picked = mod.pick(
    fixes,
    [
      { package: 'a', advisory: 'GHSA-a', reachable: false, traced: true, platform: false, evidence: 'no import' },
      { package: 'b', advisory: 'GHSA-other', reachable: true, traced: true, platform: false, evidence: 'x' },
      { package: 'c', advisory: 'GHSA-c', reachable: true, traced: true, platform: false, evidence: 'imported' },
    ],
    2,
  );
  expect(picked.unreachable.map((f) => f.package)).toEqual(['a']);
  expect(picked.unjudged.map((f) => f.package)).toEqual(['b']);
  expect(picked.file.map((f) => f.package)).toEqual(['c']);
});

test('ticketOf gives the labels bug core groom and a description with every advisory id', () => {
  const f = fix('p', 'high');
  f.advisories.push(adv('p', 'GHSA-second', 'low', '<1.5.0'));
  const ticket = mod.ticketOf(f, 'imported by src/x.ts', 'RUN-1');
  expect(ticket.labels).toEqual(['bug', 'core', 'groom']);
  expect(ticket.title).toBe('Update p from 1.0.0 to 2.0.0');
  for (const id of ['GHSA-p', 'GHSA-second']) expect(ticket.description).toContain(id);
  expect(ticket.description).toContain('imported by src/x.ts');
  expect(ticket.description).toContain('RUN-1');
});

test('ticketOf names a version outside the range when to is null', () => {
  const f = { ...fix('p', 'high'), to: null };
  expect(mod.ticketOf(f, 'e', 'R').title).toBe('Update p from 1.0.0 to a version outside <2.0.0');
});

test('fixesOf gives a transitive fix its via and a direct one none', () => {
  const nested = JSON.stringify({
    workspaces: { '': { dependencies: { host: '1.0.0', direct: '1.0.0' } } },
    packages: {
      host: ['host@1.0.0', '', { dependencies: { inner: '1.0.0' } }, 'x'],
      inner: ['inner@1.0.0', '', {}, 'x'],
      direct: ['direct@1.0.0', '', {}, 'x'],
      'direct/inner': ['inner@3.0.0', '', {}, 'x'],
    },
  });
  const fixes = mod.fixesOf(
    [adv('inner', 'GHSA-i', 'high', '<2.0.0'), adv('direct', 'GHSA-d', 'low', '<2.0.0')],
    nested,
  );
  expect(fixes.map((f) => [f.package, f.direct, f.via])).toEqual([
    ['inner', false, ['host']],
    ['direct', true, []],
  ]);
});

test('reaches counts an unreachable verdict as reachable unless it was traced or rests on the platform', () => {
  const j = (reachable: boolean, traced: boolean, platform: boolean) => ({ reachable, traced, platform });
  expect(mod.reaches(j(true, false, false))).toBe(true);
  expect(mod.reaches(j(false, true, false))).toBe(false);
  expect(mod.reaches(j(false, false, true))).toBe(false);
  expect(mod.reaches(j(false, false, false))).toBe(true);
});

test('pick files a fix judged unreachable without a trace and lists one judged unreachable on the platform', () => {
  const fixes = [fix('a', 'high'), fix('b', 'high')];
  const picked = mod.pick(
    fixes,
    [
      { package: 'a', advisory: 'GHSA-a', reachable: false, traced: false, platform: false, evidence: 'guess' },
      { package: 'b', advisory: 'GHSA-b', reachable: false, traced: false, platform: true, evidence: 'on Windows' },
    ],
    2,
  );
  expect(picked.file.map((f) => f.package)).toEqual(['a']);
  expect(picked.unreachable.map((f) => f.package)).toEqual(['b']);
});

test('evidenceLine says an untraced verdict was treated as reachable and an absent one was not judged', () => {
  const a = adv('p', 'GHSA-p', 'high', '<2.0.0');
  expect(mod.evidenceLine(a, { evidence: 'imported', traced: true, platform: false })).toBe('- GHSA-p: imported');
  expect(mod.evidenceLine(a, { evidence: 'maybe', traced: false, platform: false })).toBe(
    '- GHSA-p: maybe (not traced, so treated as reachable)',
  );
  expect(mod.evidenceLine(a, undefined)).toBe('- GHSA-p: (not judged)');
});

test('ticketedAdvisories does not count an advisory a ticket lists only under `## Added by the update`', () => {
  const cleared = adv('host', 'GHSA-aaaa-bbbb-cccc', 'high', '<2.0.0');
  const added = adv('newcomer', 'GHSA-dddd-eeee-ffff', 'high', '<3.0.0');
  const description = [
    '## Clears',
    '',
    `- \`host\` ${cleared.id} (high): t ${cleared.url}`,
    '',
    '## Added by the update',
    '',
    `- \`newcomer\` ${added.id} (high): t ${added.url}`,
    '',
    '## Why sail reaches it',
    '',
    `- \`host\` ${cleared.id}: host is imported`,
  ].join('\n');
  expect(mod.ticketedAdvisories([cleared, added], [{ title: 'Update host from 1.0.0 to 2.0.0', description }])).toEqual(
    [cleared],
  );
});
