// The security workflow's pure pieces: the cookbook's classes, the areas of the code, and the coverage record that
// rotates them.
import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = join(import.meta.dir, '..', '..', '.sail', 'workflows', 'security');
const coverage = (await import(join(dir, 'coverage.mjs'))) as {
  AREAS_PER_RUN: number;
  parseCookbook: (text: string) => { id: string; title: string; find: string; fix: string }[];
  areasOf: (paths: string[]) => string[];
  readRecord: (path: string) => { version: number; runs: number; areas: Record<string, number> };
  pickAreas: (
    areas: string[],
    record: { version: 1; runs: number; areas: Record<string, number> },
    n: number,
  ) => string[];
  recorded: (
    record: { version: 1; runs: number; areas: Record<string, number> },
    areas: string[],
    known?: string[],
  ) => { version: 1; runs: number; areas: Record<string, number> };
  writeRecord: (path: string, record: object) => void;
  recordPath: (stageOut: string, runId: string) => string | undefined;
};
const { parseCookbook, areasOf, readRecord, pickAreas, recorded, writeRecord, recordPath } = coverage;
const EMPTY = { version: 1 as const, runs: 0, areas: {} };

const scratch = mkdtempSync(join(tmpdir(), 'security-coverage-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test('parseCookbook of the committed cookbook returns the six classes, each with a find and a fix', () => {
  const classes = parseCookbook(readFileSync(join(dir, 'cookbook.md'), 'utf8'));
  expect(classes.map((each) => each.id)).toEqual([
    'untrusted-input',
    'injection',
    'permissions',
    'secrets',
    'new-hosts',
    'dependencies',
  ]);
  for (const each of classes) {
    expect(each.title.length).toBeGreaterThan(0);
    expect(each.find.length).toBeGreaterThan(0);
    expect(each.fix.length).toBeGreaterThan(0);
  }
});

test('parseCookbook throws naming a section that lacks its Fix part', () => {
  const text = '## one: First\n\n### Find\n\nlook\n\n### Fix\n\nmend\n\n## two: Second\n\n### Find\n\nlook\n';
  expect(() => parseCookbook(text)).toThrow(/two/);
});

test('parseCookbook throws on a cookbook with no class', () => {
  expect(() => parseCookbook('# Cookbook\n\nnothing here\n')).toThrow(/no class/);
});

test('areasOf names each directory under src and every other top-level directory but test, types and docs', () => {
  expect(
    areasOf([
      'src/engine/a.ts',
      'src/cli/b.ts',
      'bin/sail',
      'test/x.test.ts',
      'docs/a.md',
      'types/a.d.ts',
      'README.md',
      '.sail/project.yaml',
    ]),
  ).toEqual(['.sail', 'bin', 'src/cli', 'src/engine']);
});

test('pickAreas takes the first areas of an empty record, then the least recently covered', () => {
  expect(pickAreas(['a', 'b', 'c'], EMPTY, 2)).toEqual(['a', 'b']);
  expect(pickAreas(['a', 'b', 'c'], recorded(EMPTY, ['a', 'b'], ['a', 'b', 'c']), 2)).toEqual(['c', 'a']);
});

test('recorded counts the run, sets the covered areas to it and drops areas that no longer exist', () => {
  const first = recorded(EMPTY, ['a', 'b'], ['a', 'b', 'c']);
  expect(first).toEqual({ version: 1, runs: 1, areas: { a: 1, b: 1 } });
  expect(recorded({ ...first, areas: { ...first.areas, gone: 1 } }, ['c'], ['a', 'b', 'c'])).toEqual({
    version: 1,
    runs: 2,
    areas: { a: 1, b: 1, c: 2 },
  });
});

test('readRecord returns the empty record for a missing file, bad JSON, another version and a misshapen file', () => {
  const at = (name: string, text?: string) => {
    const path = join(scratch, name);
    if (text !== undefined) writeFileSync(path, text);
    return path;
  };
  expect(readRecord(at('missing.json'))).toEqual(EMPTY);
  expect(readRecord(at('bad.json', 'not json'))).toEqual(EMPTY);
  expect(readRecord(at('version.json', '{"version":2}'))).toEqual(EMPTY);
  expect(readRecord(at('array.json', '{"version":1,"runs":1,"areas":[]}'))).toEqual(EMPTY);
});

test('writeRecord then readRecord round-trips a record and leaves no temporary file', () => {
  const folder = mkdtempSync(join(scratch, 'write-'));
  const path = join(folder, 'security-coverage.json');
  const record = { version: 1 as const, runs: 3, areas: { '.sail': 3, 'src/cli': 2 } };
  writeRecord(path, record);
  expect(readRecord(path)).toEqual(record);
  expect(readdirSync(folder)).toEqual(['security-coverage.json']);
});

test('recordPath finds .sail-runs above the ancestor named for the run, and nothing without one', () => {
  expect(recordPath('/c/.sail-runs/R1/01-pick-areas/call-1/out', 'R1')).toBe('/c/.sail-runs/security-coverage.json');
  expect(recordPath('/elsewhere/out', 'R1')).toBeUndefined();
});
