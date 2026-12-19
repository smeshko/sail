// The committed replay set, `.sail/replay/`: its shape, its cap, and that none of its files leaks a name or a home path.
import { expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..', '..');
const SET = join(ROOT, '.sail', 'replay');

interface Entry {
  id: string;
  stage: string;
  origin: string;
  workflow: string;
  kind: string;
  runId: string;
  recorded: { costUsd: number };
  settings?: Record<string, string[]>;
}
const set = (await import(join(ROOT, 'scripts', 'replay', 'set.mjs'))) as {
  readSet(dir: string): { entries?: Entry[]; problem?: string };
  readCap(dir: string): { maxUsd?: number; problem?: string };
};
const score = (await import(join(ROOT, 'scripts', 'replay', 'score.mjs'))) as {
  estimate(entries: Entry[], trials: number): number;
};
const scan = (await import(join(ROOT, '.sail', 'lib', 'leak-scan.mjs'))) as {
  denylist(): { denied: unknown[] };
  scanLine(file: string, line: number, added: string, denied: unknown[]): { kind: string; match: string }[];
};

const files = (dir: string): string[] =>
  (readdirSync(dir, { recursive: true }) as string[])
    .map((path) => join(dir, path))
    .filter((path) => statSync(path).isFile());

test('the committed set and its cap are readable, with at least six entries', () => {
  const read = set.readSet(SET);
  expect(read.problem).toBeUndefined();
  expect((read.entries ?? []).length).toBeGreaterThanOrEqual(6);
  expect(set.readCap(SET).problem).toBeUndefined();
});

test('the set holds an agent entry and an entry with a settings binding, all from review runs of pull requests or constructed to record a catch', () => {
  const entries = set.readSet(SET).entries ?? [];
  expect(entries.some((entry) => entry.kind === 'agent')).toBe(true);
  expect(entries.some((entry) => entry.settings !== undefined && Object.keys(entry.settings).length > 0)).toBe(true);
  for (const entry of entries) {
    expect(entry.runId.startsWith('pr-') || entry.runId.startsWith('synthetic-')).toBe(true);
    expect(entry.workflow).toBe('review');
  }
});

test("each entry's origin is a stage folder of this checkout", () => {
  for (const entry of set.readSet(SET).entries ?? []) {
    expect([entry.id, existsSync(join(ROOT, entry.origin, 'stage.ts'))]).toEqual([entry.id, true]);
  }
});

test("no line of the set's files gives a hit of the leak check's exact scan, and none names a home directory", () => {
  const { denied } = scan.denylist();
  const hits: string[] = [];
  for (const file of files(SET)) {
    const shown = file.slice(ROOT.length + 1);
    for (const [i, text] of readFileSync(file, 'utf8').split('\n').entries()) {
      for (const hit of scan.scanLine(shown, i + 1, text, denied)) hits.push(`${shown}:${i + 1}: ${hit.kind}`);
      if (/\/(?:Users|home)\/[^/\s"']+\//.test(text)) hits.push(`${shown}:${i + 1}: home`);
    }
  }
  expect(hits).toEqual([]);
});

test('the set stays under 1.5 MB', () => {
  const total = files(SET).reduce((sum, file) => sum + statSync(file).size, 0);
  expect(total).toBeLessThan(1_500_000);
});

test('the cap is at least what one trial of every entry is estimated to cost', () => {
  const entries = set.readSet(SET).entries ?? [];
  expect(set.readCap(SET).maxUsd ?? 0).toBeGreaterThanOrEqual(score.estimate(entries, 1));
});
