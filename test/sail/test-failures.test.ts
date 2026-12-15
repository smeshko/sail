// The reader of Bun's test output (.sail/lib/test-failures.mjs), over a log as CI prints it, with an Actions timestamp and
// colour on every line, and over a gate's own plain output.
import { beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';

interface Failing {
  test: string;
  file: string | undefined;
}
interface Reader {
  bunVersion(text: string): string | undefined;
  failingTests(text: string, options?: { unfiled?: boolean }): Failing[];
  failures(text: string): string | undefined;
}

let lib: Reader;
beforeAll(async () => {
  lib = (await import(join(import.meta.dir, '..', '..', '.sail', 'lib', 'test-failures.mjs'))) as Reader;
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
