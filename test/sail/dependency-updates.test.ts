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
