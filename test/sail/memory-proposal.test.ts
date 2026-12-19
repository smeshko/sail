// The helpers of the propose-memory stage (ADW-628): an entry put into a memory file's text, its strings as lines for the
// leak scan, and the question Jev is asked about sameness.
import { expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readMemory } from '../../src/engine/memory';
import { withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '..', '..');
const lib = (await import(join(ROOT, 'packages/sail-workflows/lib/memory-proposal.mjs'))) as {
  SAME_ENTRY: number;
  applyEntry(text: string, entry: Entry): string;
  entryLines(entry: Entry, file: string): { file: string; line: number; text: string }[];
  leakHits(
    lines: { file: string; line: number; text: string }[],
    denied: never[],
    scanLine: unknown,
  ): { group: string }[];
  sameQuestions(entry: Entry, others: Entry[]): { state: any; questions: Record<string, any>; ids: string[] };
};
// sail's own leak scan, which the stage hands in.
const { scanLine } = (await import(join(ROOT, '.sail/lib/leak-scan.mjs'))) as { scanLine: unknown };

interface Entry {
  id: string;
  memory: string;
  source: string;
  when: { paths?: string[]; keywords?: string[] };
}

const entry = (id: string, more: Partial<Entry> = {}): Entry => ({
  id,
  memory: `Rule of ${id}: say "so" in the report.`,
  source: 'ADW-628',
  when: { keywords: ['report'], paths: ['src/**'] },
  ...more,
});

const HEADER = '# Review memory: an entry arrives by a pull request.\n# Keep one rule an entry.\n';

/** Writes `text` as `.sail/memory/review.yaml` in a temp repository and reads it back with the engine's reader. */
async function read(text: string) {
  return withTempRepo((repo) => {
    mkdirSync(join(repo.dir, '.sail', 'memory'), { recursive: true });
    writeFileSync(join(repo.dir, '.sail', 'memory', 'review.yaml'), text);
    return readMemory(join(repo.dir, '.sail'), 'review');
  });
}

test('applying an entry to a file with no entries gives a file readMemory accepts, holding it once, comments kept', async () => {
  const text = lib.applyEntry(`${HEADER}entries: []\n`, entry('first'));
  expect(text.startsWith(HEADER)).toBe(true);
  expect(await read(text)).toMatchObject({ entries: [entry('first')] });
});

test('applying an entry to a file with entries adds it last and leaves the others as they were', async () => {
  const existing = `${HEADER}entries:\n  - id: old\n    memory: Keep src/ free of side effects.\n    source: ADW-1\n    when: { paths: ['src/**'] }\n`;
  const text = lib.applyEntry(existing, entry('first'));
  expect(text).toContain(
    "  - id: old\n    memory: Keep src/ free of side effects.\n    source: ADW-1\n    when: { paths: ['src/**'] }\n",
  );
  const read1 = await read(text);
  expect('entries' in read1 && read1.entries.map((each) => each.id)).toEqual(['old', 'first']);
});

test('an entry with an id the file holds replaces that entry in its place, and the others keep their order', async () => {
  let text = `${HEADER}entries: []\n`;
  for (const id of ['a', 'b', 'c']) text = lib.applyEntry(text, entry(id));
  text = lib.applyEntry(text, entry('b', { memory: 'The new rule of b.' }));
  const found = await read(text);
  if (!('entries' in found)) throw new Error(found.message);
  expect(found.entries.map((each) => [each.id, each.memory])).toEqual([
    ['a', entry('a').memory],
    ['b', 'The new rule of b.'],
    ['c', entry('c').memory],
  ]);
});

test('a memory with quotes, colons and a hash in it survives the file as the same text', async () => {
  const odd = entry('odd', { memory: 'Say "so": # not a comment\nthen go on.', when: { keywords: ["it's", 'a: b'] } });
  const found = await read(lib.applyEntry('entries: []\n', odd));
  expect(found).toMatchObject({ entries: [odd] });
});

test('entryLines lists every string of the entry as a numbered line of the file', () => {
  expect(lib.entryLines(entry('x'), '.sail/memory/review.yaml')).toEqual([
    { file: '.sail/memory/review.yaml', line: 1, text: 'x' },
    { file: '.sail/memory/review.yaml', line: 2, text: entry('x').memory },
    { file: '.sail/memory/review.yaml', line: 3, text: 'ADW-628' },
    { file: '.sail/memory/review.yaml', line: 4, text: 'src/**' },
    { file: '.sail/memory/review.yaml', line: 5, text: 'report' },
  ]);
});

test('a line holding JIRA-123 is a leak hit, and one holding ADW-628 is not', () => {
  const at = (text: string) => ({ file: '.sail/memory/review.yaml', line: 1, text });
  expect(lib.leakHits([at('See JIRA-123 for it.')], [], scanLine).map((hit) => hit.group)).toEqual(['key:JIRA']);
  expect(lib.leakHits([at('See ADW-628 for it.')], [], scanLine)).toEqual([]);
});

test('sameQuestions asks one noul per other entry, named same-<n>, with both texts in the state', () => {
  const asked = lib.sameQuestions(entry('new'), [entry('a'), entry('b')]);
  expect(asked.ids).toEqual(['same-1', 'same-2']);
  expect(Object.keys(asked.questions)).toEqual(['same-1', 'same-2']);
  expect(asked.questions['same-1']).toMatchObject({ type: 'noul' });
  expect(asked.state.entry.memory).toBe(entry('new').memory);
  expect(asked.state.others['same-2'].memory).toBe(entry('b').memory);
  expect(lib.SAME_ENTRY).toBe(0.8);
});

test.each([
  ['an unindented list', 'entries:\n- id: old\n  memory: Keep it.\n  source: ADW-1\n  when: { keywords: [kept] }\n'],
  [
    'a list indented by four',
    'entries:\n    - id: old\n      memory: Keep it.\n      source: ADW-1\n      when: { keywords: [kept] }\n',
  ],
  ['a flow list', 'entries: [{ id: old, memory: Keep it., source: ADW-1, when: { keywords: [kept] } }]\n'],
])('applying an entry to %s keeps the entries it held', async (_name, list) => {
  const text = lib.applyEntry(`${HEADER}${list}`, entry('first'));
  const read1 = await read(text);
  expect('entries' in read1 && read1.entries.map((each) => each.id)).toEqual(['old', 'first']);
  expect(text.startsWith(HEADER)).toBe(true);
});

test.each(['404', '1e3', 'true', 'null'])(
  'an entry whose id YAML would read as no string (%s) still gives a file readMemory accepts, and replaces itself',
  async (id) => {
    const once = lib.applyEntry(`${HEADER}entries: []\n`, entry(id));
    const twice = lib.applyEntry(once, entry(id, { memory: 'The second word.' }));
    const read1 = await read(twice);
    expect('entries' in read1 && read1.entries.map((each) => [each.id, each.memory])).toEqual([
      [id, 'The second word.'],
    ]);
  },
);
