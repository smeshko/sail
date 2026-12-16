import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitCeiling } from '../../src/engine/git-env';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function folder(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sail-git-env-')));
  dirs.push(dir);
  return dir;
}

test('gitCeiling is the run directory alone when the caller set no ceiling or an empty one', () => {
  const dir = folder();
  expect(gitCeiling(dir, {})).toBe(dir);
  expect(gitCeiling(dir, { GIT_CEILING_DIRECTORIES: '' })).toBe(dir);
  expect(gitCeiling(dir, { GIT_CEILING_DIRECTORIES: undefined })).toBe(dir);
});

test("gitCeiling keeps the caller's value after the run directory, a leading empty entry included", () => {
  const dir = folder();
  expect(gitCeiling(dir, { GIT_CEILING_DIRECTORIES: '/caller/ceiling' })).toBe(`${dir}:/caller/ceiling`);
  expect(gitCeiling(dir, { GIT_CEILING_DIRECTORIES: ':/a:/b' })).toBe(`${dir}::/a:/b`);
});

test('gitCeiling resolves a symlinked run directory, as git compares physical paths', () => {
  const dir = folder();
  mkdirSync(join(dir, 'real'));
  symlinkSync(join(dir, 'real'), join(dir, 'link'));
  expect(gitCeiling(join(dir, 'link'), {})).toBe(join(dir, 'real'));
});

test("gitCeiling gives a run directory that doesn't exist as it was given", () => {
  const dir = join(folder(), 'missing');
  expect(gitCeiling(dir, {})).toBe(dir);
});
