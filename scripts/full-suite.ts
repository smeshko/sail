// Whether a test run is the whole suite or broad, and whether the whole suite may run here. scripts/test.ts refuses it outside
// CI: it is the verify check of every pull request, and takes about ten minutes there, longer on a laptop. It also says
// when a selection of test files is narrow enough for validate to run without the machine's gate lock.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The `bun test` options that take their value as the next argument. */
const VALUED = new Set([
  '--timeout',
  '-t',
  '--test-name-pattern',
  '--reporter',
  '--reporter-outfile',
  '--coverage-reporter',
  '--coverage-dir',
  '--preload',
  '--rerun-each',
  '--seed',
  '--path-ignore-patterns',
  '--max-concurrency',
]);
const WHOLE = /^(\.\/?|(\.\/)?test\/?)$/;

/** The path arguments of `args`, skipping options and their values, and whether a test name filter is given. */
function paths(args: readonly string[]): { paths: string[]; named: boolean } {
  const found: string[] = [];
  let named = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at] ?? '';
    if (arg === '-t' || arg.startsWith('--test-name-pattern')) named = true;
    if (arg.startsWith('-')) {
      if (VALUED.has(arg)) at++;
      continue;
    }
    found.push(arg);
  }
  return { paths: found, named };
}

/** Whether `args` run every test: no path narrower than test/, and no name filter. */
export function wholeSuite(args: readonly string[]): boolean {
  const { paths: found, named } = paths(args);
  return !named && found.every((path) => WHOLE.test(path));
}

/** The most test files a run may name and still count as narrow. */
export const BROAD_FILES = 5;

/** Whether `args` run many tests: no path, a folder or filter rather than a file, or more than BROAD_FILES files. */
export function broadRun(args: readonly string[]): boolean {
  const { paths: found } = paths(args);
  return found.length === 0 || found.length > BROAD_FILES || found.some((path) => !path.endsWith('.test.ts'));
}

/** The longest a file may have taken when last run and still run outside the gate lock. */
export const LONG_FILE_MS = 60_000;

/** The file in the common git directory that scripts/test.ts records each test file's milliseconds in. */
export const TIMINGS_FILE = 'sail-test-timings.json';

/** The milliseconds per test file recorded in `path`, or none when it is missing, invalid or not version 1. */
export function readTimings(path: string): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return {};
    const { version, files } = parsed as { version?: unknown; files?: unknown };
    if (version !== 1 || typeof files !== 'object' || files === null) return {};
    return files as Record<string, number>;
  } catch {
    return {};
  }
}

/**
 * The `bun test` options that read the per-file timings in `commonDir` and record this run's. A run filtered by name only
 * reads them: Bun would record the filtered tests' time as the whole file's, so a long file would read as a short one.
 */
export function timingOptions(args: readonly string[], commonDir: string): string[] {
  const read = `--timings=${join(commonDir, TIMINGS_FILE)}`;
  return paths(args).named ? [read] : [read, '--update-timings'];
}

/** Whether `files` may run without the gate lock: none, or at most BROAD_FILES test files, each timed at LONG_FILE_MS or less. */
export function narrowSelection(files: readonly string[], timings: Readonly<Record<string, number>>): boolean {
  if (files.length === 0) return true;
  if (broadRun(files)) return false;
  return files.every((file) => {
    const ms = timings[file.replace(/^\.\//, '')];
    return typeof ms === 'number' && Number.isFinite(ms) && ms <= LONG_FILE_MS;
  });
}

/** Whether the whole suite may run here: on CI, or when SAIL_FULL_SUITE=1 asks for it. */
export function fullSuiteAllowed(env: Record<string, string | undefined>): boolean {
  return (env.CI !== undefined && env.CI !== '' && env.CI !== 'false') || env.SAIL_FULL_SUITE === '1';
}
