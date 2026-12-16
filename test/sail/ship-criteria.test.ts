// The ship criteria library: `shipCheck` on changes, `parseNumstat`, and the excluded list's paths.
import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..');

interface Change {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
}
interface Check {
  ok: boolean;
  paths: string[];
  files: number;
  lines: number;
  missed: string[];
}
const lib = (await import(join(ROOT, '.sail', 'lib', 'ship-criteria.mjs'))) as {
  EXCLUDED: { path: string; why: string }[];
  parseNumstat(text: string): Change[];
  shipCheck(changes: Change[]): Check;
};

const change = (path: string, added = 1, deleted = 0, binary = false): Change => ({ path, added, deleted, binary });

test('shipCheck is ok for 3 files and 100 lines outside test/ plus any number of lines under test/', () => {
  const result = lib.shipCheck([
    change('src/a.ts', 50, 10),
    change('src/b.ts', 20, 10),
    change('src/c.ts', 10, 0),
    change('test/a.test.ts', 900, 400),
  ]);
  expect(result.ok).toBe(true);
  expect(result.files).toBe(3);
  expect(result.lines).toBe(100);
  expect(result.missed).toEqual([]);
});

test('shipCheck names a fourth file outside test/', () => {
  const result = lib.shipCheck(['a', 'b', 'c', 'd'].map((name) => change(`src/${name}.ts`)));
  expect(result.ok).toBe(false);
  expect(result.missed).toEqual(['at most 3 files outside tests: it changes 4']);
});

test('shipCheck names a 101st changed line outside test/', () => {
  const result = lib.shipCheck([change('src/a.ts', 100, 1)]);
  expect(result.missed).toEqual(['at most 100 changed lines outside tests: it changes 101']);
});

test('shipCheck names a binary file outside test/ and lets one under test/ be', () => {
  expect(lib.shipCheck([change('assets/a.png', 0, 0, true)]).missed).toEqual([
    'no binary file outside tests: assets/a.png',
  ]);
  expect(lib.shipCheck([change('test/a.png', 0, 0, true)]).ok).toBe(true);
});

test('shipCheck names each excluded path with the reason of its group', () => {
  for (const entry of lib.EXCLUDED) {
    const path = entry.path.endsWith('/') ? `${entry.path}x.ts` : entry.path;
    const result = lib.shipCheck([change(path)]);
    expect(result.ok).toBe(false);
    expect(result.missed).toEqual([`${entry.why}: ${path}`]);
  }
});

test('shipCheck names a gate file as a gate file', () => {
  expect(lib.shipCheck([change('.github/workflows/verify.yml')]).missed).toEqual([
    'no change to a gate file: .github/workflows/verify.yml',
  ]);
});

test('parseNumstat reads added, deleted, binary files and a path with a tab', () => {
  const text = '3\t1\tsrc/a.ts\0-\t-\tassets/a.png\0\0'.concat('2\t0\tsrc/x\ty.ts\0');
  expect(lib.parseNumstat(text)).toEqual([
    { path: 'src/a.ts', added: 3, deleted: 1, binary: false },
    { path: 'assets/a.png', added: 0, deleted: 0, binary: true },
    { path: 'src/x\ty.ts', added: 2, deleted: 0, binary: false },
  ]);
});

test('every literal file path and folder in EXCLUDED exists in the repository', () => {
  for (const entry of lib.EXCLUDED) expect(existsSync(join(ROOT, entry.path))).toBe(true);
});
