// scripts/full-suite.ts says when a run is the whole suite, which scripts/test.ts refuses outside CI: it takes about ten
// minutes, and CI's verify runs it on every pull request.
import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BROAD_FILES,
  broadRun,
  fullSuiteAllowed,
  LONG_FILE_MS,
  narrowSelection,
  readTimings,
  TIMINGS_FILE,
  timingOptions,
  wholeSuite,
} from '../../scripts/full-suite';

const LAUNCHER = join(import.meta.dir, '..', '..', 'scripts', 'test.ts');

test('a run with no path, or one no narrower than test/, is the whole suite', () => {
  for (const args of [[], ['--coverage'], ['--timeout', '60000', './test'], ['test'], ['test/'], ['.'], ['./']]) {
    expect({ args, whole: wholeSuite(args) }).toEqual({ args, whole: true });
  }
});

test('a file, a folder under test/ or a name filter narrows the run, and a flag value is no path', () => {
  for (const args of [
    ['./test/cli/port.test.ts'],
    ['test/cli'],
    ['show'],
    ['--timeout', '60000', './test/isolation.test.ts'],
    ['-t', 'prints the total'],
    ['--test-name-pattern=prints the total'],
  ]) {
    expect({ args, whole: wholeSuite(args) }).toEqual({ args, whole: false });
  }
  expect(wholeSuite(['--timeout', 'test/cli'])).toBe(true);
});

test('a run with no path, a folder, a name filter alone or more than 5 files is broad', () => {
  const files = (count: number) => Array.from({ length: count }, (_, at) => `./test/a${at}.test.ts`);
  for (const args of [[], ['./test/cli'], files(6), ['-t', 'name'], ['--coverage']]) {
    expect({ args, broad: broadRun(args) }).toEqual({ args, broad: true });
  }
});

test('up to 5 named test files are narrow, and a flag value is no path', () => {
  const files = (count: number) => Array.from({ length: count }, (_, at) => `./test/a${at}.test.ts`);
  for (const args of [files(1), files(5), ['--timeout', '5', './test/a.test.ts'], ['-t', 'name', './test/a.test.ts']]) {
    expect({ args, broad: broadRun(args) }).toEqual({ args, broad: false });
  }
});

test('the whole suite is allowed on CI, or with SAIL_FULL_SUITE=1, and nowhere else', () => {
  expect(fullSuiteAllowed({ CI: 'true' })).toBe(true);
  expect(fullSuiteAllowed({ SAIL_FULL_SUITE: '1' })).toBe(true);
  expect(fullSuiteAllowed({})).toBe(false);
  expect(fullSuiteAllowed({ CI: '' })).toBe(false);
  expect(fullSuiteAllowed({ CI: 'false', SAIL_FULL_SUITE: '0' })).toBe(false);
});

test('outside CI the launcher refuses the whole suite with exit 2, saying how to run less, before any test runs', () => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== 'CI' && key !== 'SAIL_FULL_SUITE') env[key] = value;
  }
  const result = Bun.spawnSync([process.execPath, LAUNCHER, '--coverage'], { env });
  expect(result.exitCode).toBe(2);
  expect(result.stdout.toString()).toBe('');
  expect(result.stderr.toString()).toBe(
    'scripts/test.ts: the whole suite runs on CI, as the verify check of every pull request. ' +
      'Locally, run test files or folders by name (bun run test ./test/cli/port.test.ts), ' +
      'or bun run gate for the ones your branch affects. SAIL_FULL_SUITE=1 runs it here anyway.\n',
  );
});

const shortFiles = (count: number) => Array.from({ length: count }, (_, at) => `test/s${at}.test.ts`);
const timed = (files: readonly string[], ms: number) => Object.fromEntries(files.map((file) => [file, ms]));

test('BROAD_FILES short files are a narrow selection and one more is not', () => {
  const few = shortFiles(BROAD_FILES);
  expect(narrowSelection(shortFiles(1), timed(shortFiles(1), 400))).toBe(true);
  expect(narrowSelection(few, timed(few, LONG_FILE_MS))).toBe(true);
  const many = shortFiles(BROAD_FILES + 1);
  expect(narrowSelection(many, timed(many, 400))).toBe(false);
});

test('a long file, an untimed file and a non-test path each make a selection not narrow', () => {
  expect(narrowSelection(['test/a.test.ts'], { 'test/a.test.ts': LONG_FILE_MS + 1 })).toBe(false);
  expect(narrowSelection(['test/a.test.ts'], {})).toBe(false);
  expect(narrowSelection(['gate passed'], { 'gate passed': 1 })).toBe(false);
});

test('an empty selection is narrow, and a ./ path finds its timing without the ./', () => {
  expect(narrowSelection([], {})).toBe(true);
  expect(narrowSelection(['./test/a.test.ts'], { 'test/a.test.ts': 5 })).toBe(true);
});

test('readTimings returns the files of a version 1 file and nothing for a missing, invalid or other-version one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'timings-'));
  const write = (name: string, text: string) => {
    writeFileSync(join(dir, name), text);
    return join(dir, name);
  };
  expect(readTimings(write('ok.json', JSON.stringify({ version: 1, files: { 'test/a.test.ts': 12 } })))).toEqual({
    'test/a.test.ts': 12,
  });
  expect(readTimings(join(dir, 'missing.json'))).toEqual({});
  expect(readTimings(write('bad.json', '{nope'))).toEqual({});
  expect(readTimings(write('v2.json', JSON.stringify({ version: 2, files: { 'test/a.test.ts': 12 } })))).toEqual({});
});

test('a run records its timings, and one filtered by name only reads them', () => {
  const file = `--timings=/repo/.git/${TIMINGS_FILE}`;
  expect(timingOptions(['test/a.test.ts'], '/repo/.git')).toEqual([file, '--update-timings']);
  for (const filter of [['-t', '^a$'], ['--test-name-pattern', '^a$'], ['--test-name-pattern=^a$']]) {
    expect(timingOptions(['test/a.test.ts', ...filter], '/repo/.git')).toEqual([file]);
  }
  expect(readFileSync(LAUNCHER, 'utf8')).toContain('timingOptions(args, ');
});

test('with the real Bun, a rerun by name leaves the recorded time of a long file alone', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rerun-'));
  writeFileSync(
    join(dir, 'long.test.ts'),
    "import { test } from 'bun:test';\ntest('slow', () => Bun.sleep(700));\ntest('quick', () => {});\n",
  );
  const run = (...args: string[]) => {
    const child = Bun.spawnSync(
      [process.execPath, 'test', '--parallel=1', ...timingOptions(args, dir), './long.test.ts', ...args],
      { cwd: dir, stdout: 'pipe', stderr: 'pipe' },
    );
    expect(child.exitCode).toBe(0);
    return readTimings(join(dir, TIMINGS_FILE));
  };
  const full = run();
  expect(full['long.test.ts']).toBeGreaterThanOrEqual(700);
  expect(run('-t', '^quick$')).toEqual(full);
});
