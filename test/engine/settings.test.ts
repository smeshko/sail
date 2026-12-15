import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { readSettings } from '../../src/engine/settings';
import { withTempRepo } from '../helpers/temp-repo';

const schema = z.object({ threshold: z.number().min(0).max(1), limit: z.number().int().default(3) }).strict();

/** A workflow folder holding `text` as its settings.json, or none. */
function folder(root: string, text?: string): string {
  const dir = join(root, 'wf');
  mkdirSync(dir, { recursive: true });
  if (text !== undefined) writeFileSync(join(dir, 'settings.json'), text);
  return dir;
}

test('a valid file gives the schema’s parsed value, defaults applied, and the file', async () => {
  await withTempRepo((repo) => {
    const dir = folder(repo.dir, '{"threshold":0.7}');
    expect(readSettings(dir, { settings: schema })).toEqual({
      settings: { threshold: 0.7, limit: 3 },
      file: join(dir, 'settings.json'),
    });
  });
});

test('a workflow with no settings and no file has none', async () => {
  await withTempRepo((repo) => {
    expect(readSettings(folder(repo.dir), {})).toEqual({});
  });
});

test.each([
  ['text that is not JSON', '{nope', 'not valid JSON'],
  ['a JSON array', '[1]', 'must hold a JSON object'],
  ['a value over its bound', '{"threshold":2}', 'threshold: '],
  ['a misspelt key', '{"threshold":0.5,"treshold":1}', "breaks the workflow's settings schema"],
])('a file with %s is refused', async (_, text, reason) => {
  await withTempRepo((repo) => {
    const dir = folder(repo.dir, text);
    const read = readSettings(dir, { settings: schema });
    expect(read).toEqual({ file: join(dir, 'settings.json'), refused: expect.stringContaining(reason) });
  });
});

test('a missing file is refused when the workflow declares settings', async () => {
  await withTempRepo((repo) => {
    const dir = folder(repo.dir);
    expect(readSettings(dir, { settings: schema })).toEqual({
      file: join(dir, 'settings.json'),
      refused: 'the workflow declares settings, and this file is missing',
    });
  });
});

test('a file beside a workflow that declares no settings is refused', async () => {
  await withTempRepo((repo) => {
    const dir = folder(repo.dir, '{}');
    expect(readSettings(dir, {})).toEqual({
      file: join(dir, 'settings.json'),
      refused: 'the workflow declares no settings, so nothing reads this file',
    });
  });
});

test('a schema whose parsed value is no object is refused', async () => {
  await withTempRepo((repo) => {
    const dir = folder(repo.dir, '{"a":1}');
    expect(readSettings(dir, { settings: z.object({ a: z.number() }).transform((v) => v.a) })).toEqual({
      file: join(dir, 'settings.json'),
      refused: 'the settings schema must give a JSON object',
    });
  });
});

test.each([
  ['a Date', z.object({ since: z.coerce.date() }), '{"since":"2026-01-02"}'],
  ['a Map', z.object({ a: z.number() }).transform((v) => ({ m: new Map([['a', v.a]]) })), '{"a":1}'],
  ['a bigint', z.object({ n: z.coerce.bigint() }), '{"n":"5"}'],
])('a schema whose parsed value holds %s, which JSON does not keep, is refused', async (_, settings, text) => {
  await withTempRepo((repo) => {
    const dir = folder(repo.dir, text);
    expect(readSettings(dir, { settings: settings as never })).toEqual({
      file: join(dir, 'settings.json'),
      refused: expect.stringContaining('the settings schema must give plain JSON'),
    });
  });
});
