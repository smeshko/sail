// The reader of Bun's test output (packages/sail-workflows/lib/test-failures.mjs), over a log as CI prints it, with an Actions timestamp and
// colour on every line, and over a gate's own plain output.
import { beforeAll, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Failing {
  test: string;
  file: string | undefined;
}
interface Reader {
  bunVersion(text: string): string | undefined;
  failingTests(text: string, options?: { unfiled?: boolean }): Failing[];
  failures(text: string): string | undefined;
  lineThreshold(bunfigText: string): number | undefined;
  underThreshold(text: string, threshold: number): { file: string; lines: number; uncovered: string }[];
  coverageGaps(text: string, threshold: number): string | undefined;
}

let lib: Reader;
beforeAll(async () => {
  lib = (await import(
    join(import.meta.dir, '..', '..', 'packages', 'sail-workflows', 'lib', 'test-failures.mjs')
  )) as Reader;
});

const PLAIN = `bun test v1.4.2 (744846f84) 4x PARALLEL
(fail) before any header [1.00ms]

test/a.test.ts:
(pass) a works [0.10ms]
error: expected 1, got 2
      at test/a.test.ts:4:3
(fail) a counts > twice [12.50ms]

test/b.test.ts:
(skip) b live
(pass) b works
error: timed out
(fail) b waits [1.20s]


2 tests failed:
(fail) a counts > twice [12.50ms]
(fail) b waits [1.20s]

 2 pass
 1 skip
 3 fail
Ran 6 tests across 2 files. [2.00s]
`;
const ESC = String.fromCharCode(27);
/** `PLAIN` as a CI job log holds it. */
const CI = PLAIN.split('\n')
  .map((line) => `2026-12-15T18:23:09.6858605Z ${ESC}[0m${line}${ESC}[0m`)
  .join('\n');

test.each([
  ["a gate's own output", PLAIN],
  ['a CI job log', CI],
])('failingTests names each failed test of %s once, with the file whose header stands above it', (_, text) => {
  expect(lib.failingTests(text)).toEqual([
    { test: 'a counts > twice', file: 'test/a.test.ts' },
    { test: 'b waits', file: 'test/b.test.ts' },
  ]);
});

test('failingTests keeps a failure above every header only when asked for the unfiled ones', () => {
  expect(lib.failingTests(PLAIN, { unfiled: true })[0]).toEqual({ test: 'before any header', file: undefined });
});

test('failures gives each failed test once, the errors printed above it and none of a passed one, then the counts', () => {
  const text = lib.failures(CI) ?? '';
  expect(
    text.startsWith('3 failing tests:\n\n(fail) before any header\n(fail) a counts > twice\n(fail) b waits\n\n'),
  ).toBe(true);
  expect(text).toContain('error: expected 1, got 2\n      at test/a.test.ts:4:3\n(fail) a counts > twice');
  expect(text).toContain('error: timed out\n(fail) b waits');
  expect(text).not.toContain('(pass)');
  expect(text.endsWith(' 2 pass\n 1 skip\n 3 fail\nRan 6 tests across 2 files. [2.00s]')).toBe(true);
});

test('failures says one failing test in the singular, stops adding errors past 5,000 characters, and is undefined with none', () => {
  expect(lib.failures('(fail) alone [1.00ms]\n')?.startsWith('1 failing test:\n')).toBe(true);
  const long = 'x'.repeat(4000);
  const many = lib.failures(`${long}\n(fail) one\n${long}\n(fail) two\n`) ?? '';
  expect(many).toContain('(fail) one\n(fail) two');
  expect(many.split(long)).toHaveLength(2);
  expect(lib.failures('(pass) fine\n 1 pass\n')).toBeUndefined();
});

test('bunVersion reads the version from the banner, and is undefined without one', () => {
  expect([lib.bunVersion(CI), lib.bunVersion('no banner')]).toEqual(['1.4.2', undefined]);
});

const RULE = '-------------------------------------------------|---------|---------|-------------------';
const HEAD = 'File                                             | % Funcs | % Lines | Uncovered Line #s';
const TABLE = [
  RULE,
  HEAD,
  RULE,
  'All files                                        |   99.26 |   99.06 |',
  ' packages/sail-workflows/lib/gate-lock.mjs                         |  100.00 |   88.89 | 56-57,71,79-82,115',
  ' packages/sail-workflows/lib/jev-first.mjs                         |   93.33 |   70.33 | 74-100',
  RULE,
];
const stamp = (rows: string[]) => rows.map((row) => `2026-12-16T00:11:11.0474418Z ${row}`).join('\n');
const COVERED = stamp([
  'test/sail/groom-run.test.ts:',
  'error: expected manual, got planned',
  '(fail) groom rules a ticket manual: labels it manual, plans nothing, and still applies its relation [5120.96ms]',
  ...TABLE,
  ' 1 fail',
  'Ran 8731 tests across 388 files. [641.89s]',
]);
const COVERAGE_ONLY = stamp([...TABLE, ' 0 fail', 'Ran 8731 tests across 388 files. [641.89s]']);
const SECTION =
  'Files under the 80% line threshold (bunfig.toml), which fails `verify` though every test passes:\n' +
  'packages/sail-workflows/lib/jev-first.mjs: 70.33% of lines, uncovered 74-100';

test('coverageGaps lists the file under the threshold beside the failing test', () => {
  expect(lib.failures(COVERED)).toContain('(fail) groom rules a ticket manual');
  expect(lib.coverageGaps(COVERED, 0.8)).toBe(SECTION);
});

test('coverageGaps names the file when only coverage fails, where failures is undefined', () => {
  expect(lib.failures(COVERAGE_ONLY)).toBeUndefined();
  expect(lib.coverageGaps(COVERAGE_ONLY, 0.8)).toBe(SECTION);
});

test('underThreshold lists only table rows under the threshold, in a plain log too', () => {
  const plain = TABLE.join('\n');
  expect(lib.underThreshold(plain, 0.8)).toEqual([
    { file: 'packages/sail-workflows/lib/jev-first.mjs', lines: 70.33, uncovered: '74-100' },
  ]);
  const exact = [...TABLE, ' x.mjs | 100.00 | 80.00 | 1'].join('\n');
  expect(lib.underThreshold(exact, 0.8).map((row) => row.file)).toEqual(['packages/sail-workflows/lib/jev-first.mjs']);
  const seventy = ['File | % Funcs | % Lines | Uncovered Line #s', ' y.mjs | 1 | 70.00 | 3'].join('\n');
  expect(lib.underThreshold(seventy, 0.7)).toEqual([]);
});

test('underThreshold ignores a pipe line outside a table and orders the lowest first', () => {
  expect(
    lib.underThreshold(`a | 1 | 2 | 3\n${TABLE.join('\n')}\n 1 fail\nb | 1 | 2 | 3`, 0.8).map((row) => row.file),
  ).toEqual(['packages/sail-workflows/lib/jev-first.mjs']);
  expect(lib.underThreshold(TABLE.join('\n'), 0.9).map((row) => row.file)).toEqual([
    'packages/sail-workflows/lib/jev-first.mjs',
    'packages/sail-workflows/lib/gate-lock.mjs',
  ]);
});

test('underThreshold lists a file in two tables once, with its last row, and renders no uncovered lines bare', () => {
  const head = 'File | % Funcs | % Lines | Uncovered Line #s';
  const text = [head, ' a.mjs | 1 | 10.00 | 1-2', '', head, ' a.mjs | 1 | 20.00 |'].join('\n');
  expect(lib.underThreshold(text, 0.8)).toEqual([{ file: 'a.mjs', lines: 20, uncovered: '' }]);
  expect(lib.coverageGaps(text, 0.8)?.endsWith('\na.mjs: 20.00% of lines')).toBe(true);
});

test('coverageGaps lists 20 files and counts the rest, and is undefined without a table', () => {
  const rows = Array.from({ length: 23 }, (_, i) => ` f${String(i).padStart(2, '0')}.mjs | 1 | ${10 + i}.00 | 1`);
  const text = ['File | % Funcs | % Lines | Uncovered Line #s', ...rows].join('\n');
  const gaps = (lib.coverageGaps(text, 0.825) ?? '').split('\n');
  expect(gaps[0]).toContain('82.5%');
  expect(gaps).toHaveLength(22);
  expect(gaps[21]).toBe('and 3 more');
  expect(lib.coverageGaps('no table here', 0.8)).toBeUndefined();
});

test('lineThreshold reads the lines threshold, the bare number, and nothing else', () => {
  expect(lib.lineThreshold(readFileSync(join(import.meta.dir, '..', '..', 'bunfig.toml'), 'utf8'))).toBe(0.8);
  expect(lib.lineThreshold('[test]\ncoverageThreshold = 0.8\n')).toBe(0.8);
  expect(lib.lineThreshold('[test]\nx = 1\n')).toBeUndefined();
  expect(lib.lineThreshold('[test]\ncoverageThreshold = { functions = 0.9 }\n')).toBeUndefined();
  expect(lib.lineThreshold('not = = toml')).toBeUndefined();
});
