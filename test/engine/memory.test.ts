// readMemory(), changedPaths() and matchEntries(): a memory file's validation, the files a patch changes, and which
// entries a call's paths and bindings load.
import { expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { changedPaths, type MemoryEntry, MemoryProposal, matchEntries, readMemory } from '../../src/engine/memory';
import { withTempRepo } from '../helpers/temp-repo';

const VALID = `entries:
  - id: shout-flag
    memory: Upper-casing is a flag, never a new command.
    source: ADW-1
    when:
      keywords: [SHOUT]
  - id: greet-paths
    memory: Greeting code lives in src/greet.
    source: ADW-2
    when:
      paths: ['src/greet.*']
`;

/** Writes `text` as `.sail/memory/review.yaml` of a temp repository and reads it. */
async function readText(text: string | undefined) {
  return withTempRepo((repo) => {
    const sail = join(repo.dir, '.sail');
    mkdirSync(join(sail, 'memory'), { recursive: true });
    if (text !== undefined) writeFileSync(join(sail, 'memory', 'review.yaml'), text);
    return readMemory(sail, 'review');
  });
}

test('readMemory returns the entries of a valid file, with the path relative to the workspace', async () => {
  const read = await readText(VALID);
  expect(read).toEqual({
    path: '.sail/memory/review.yaml',
    entries: [
      {
        id: 'shout-flag',
        memory: 'Upper-casing is a flag, never a new command.',
        source: 'ADW-1',
        when: { keywords: ['SHOUT'] },
      },
      {
        id: 'greet-paths',
        memory: 'Greeting code lives in src/greet.',
        source: 'ADW-2',
        when: { paths: ['src/greet.*'] },
      },
    ],
  });
});

test('readMemory returns no entries for `entries: []`', async () => {
  expect(await readText('entries: []\n')).toEqual({ path: '.sail/memory/review.yaml', entries: [] });
});

test.each<[string, string | undefined, string]>([
  ['an id that is missing', 'entries:\n  - { memory: m, source: s, when: { keywords: [k] } }\n', 'id'],
  ['a when with nothing in it', 'entries:\n  - { id: a, memory: m, source: s, when: {} }\n', 'when'],
  ['an unknown key', 'entries:\n  - { id: a, memory: m, source: s, when: { keyword: [k] } }\n', 'keyword'],
  [
    'a duplicate id',
    'entries:\n  - { id: a, memory: m, source: s, when: { keywords: [k] } }\n  - { id: a, memory: n, source: s, when: { keywords: [k] } }\n',
    "duplicate id 'a'",
  ],
  [
    'an id that is no lowercase name',
    'entries:\n  - { id: A_b, memory: m, source: s, when: { keywords: [k] } }\n',
    'id',
  ],
  ['YAML that does not parse', 'entries: [\n', 'parse'],
  ['a file that is not a mapping of entries', '- a\n', 'entries'],
])('readMemory refuses %s, naming the file', async (_name, text, problem) => {
  const read = await readText(text);
  expect(read).toHaveProperty('message');
  const message = (read as { message: string }).message;
  expect(message.startsWith('memory file .sail/memory/review.yaml')).toBe(true);
  expect(message).toContain(problem);
});

test('readMemory refuses a file that does not exist', async () => {
  expect(await readText(undefined)).toEqual({ message: "memory file .sail/memory/review.yaml doesn't exist" });
});

test('readMemory refuses a directory where the file should be', async () => {
  const read = await withTempRepo((repo) => {
    const sail = join(repo.dir, '.sail');
    mkdirSync(join(sail, 'memory', 'review.yaml'), { recursive: true });
    return readMemory(sail, 'review');
  });
  expect(read).toEqual({ message: 'memory file .sail/memory/review.yaml is not a regular file' });
});

test('readMemory refuses a symlink that leaves .sail/', async () => {
  const read = await withTempRepo((repo) => {
    const sail = join(repo.dir, '.sail');
    mkdirSync(join(sail, 'memory'), { recursive: true });
    writeFileSync(join(repo.dir, 'outside.yaml'), 'entries: []\n');
    symlinkSync(join(repo.dir, 'outside.yaml'), join(sail, 'memory', 'review.yaml'));
    return readMemory(sail, 'review');
  });
  expect(read).toEqual({ message: 'memory file .sail/memory/review.yaml is outside .sail/' });
});

const MODIFIED = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1 +1 @@
-x
+y
`;

test('changedPaths names the file a patch modifies once', () => {
  expect(changedPaths(MODIFIED)).toEqual(['src/a.ts']);
});

test('changedPaths names a new file and leaves /dev/null out', () => {
  const patch =
    'diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1 @@\n+x\n';
  expect(changedPaths(patch)).toEqual(['src/new.ts']);
});

test('changedPaths names a deleted file', () => {
  const patch =
    'diff --git a/src/old.ts b/src/old.ts\ndeleted file mode 100644\n--- a/src/old.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n';
  expect(changedPaths(patch)).toEqual(['src/old.ts']);
});

test('changedPaths names both ends of a rename', () => {
  const patch = 'diff --git a/src/a.ts b/src/b.ts\nsimilarity index 100%\nrename from src/a.ts\nrename to src/b.ts\n';
  expect(changedPaths(patch)).toEqual(['src/a.ts', 'src/b.ts']);
});

test('changedPaths names a binary file', () => {
  const patch =
    'diff --git a/img/x.png b/img/x.png\nindex 111..222 100644\nBinary files a/img/x.png and b/img/x.png differ\n';
  expect(changedPaths(patch)).toEqual(['img/x.png']);
});

test('changedPaths gives the paths of several files in order', () => {
  expect(changedPaths(`${MODIFIED}diff --git a/z.md b/z.md\n--- a/z.md\n+++ b/z.md\n`)).toEqual(['src/a.ts', 'z.md']);
});

test('changedPaths unquotes a C-quoted name, a non-ASCII one, a tab and a quote included, in every header (review R1)', () => {
  const modified =
    'diff --git "a/docs/caf\\303\\251.md" "b/docs/caf\\303\\251.md"\nindex 111..222 100644\n' +
    '--- "a/docs/caf\\303\\251.md"\n+++ "b/docs/caf\\303\\251.md"\n@@ -1 +1 @@\n-x\n+y\n';
  const renamed =
    'diff --git "a/x\\ty.md" "b/say \\"hi\\".md"\nsimilarity index 100%\n' +
    'rename from "x\\ty.md"\nrename to "say \\"hi\\".md"\n';
  const binary =
    'diff --git "a/img/\\303\\251.png" "b/img/\\303\\251.png"\nindex 111..222 100644\nGIT binary patch\nliteral 1\n';
  expect(changedPaths(modified + renamed + binary)).toEqual(['docs/café.md', 'x\ty.md', 'say "hi".md', 'img/é.png']);
  expect(
    matchEntries([{ id: 'docs', memory: 'm', source: 's', when: { paths: ['docs/**'] } }], {
      paths: changedPaths(modified),
      texts: [],
    }).map(({ id }) => id),
  ).toEqual(['docs']);
});

const ENTRIES: MemoryEntry[] = [
  { id: 'by-path', memory: 'm1', source: 's', when: { paths: ['src/**'] } },
  { id: 'by-word', memory: 'm2', source: 's', when: { keywords: ['SHOUT'] } },
  { id: 'both', memory: 'm3', source: 's', when: { paths: ['src/**'], keywords: ['shout'] } },
  { id: 'neither', memory: 'm4', source: 's', when: { paths: ['docs/**'], keywords: ['zebra'] } },
];
const ids = (found: MemoryEntry[]) => found.map(({ id }) => id);

test('matchEntries loads an entry on its path alone', () => {
  expect(ids(matchEntries(ENTRIES, { paths: ['src/a.ts'], texts: ['nothing'] }))).toEqual(['by-path', 'both']);
});

test('matchEntries loads an entry on a keyword in another case alone', () => {
  expect(ids(matchEntries(ENTRIES, { paths: [], texts: ['the --Shout flag'] }))).toEqual(['by-word', 'both']);
});

test('matchEntries loads an entry that matches by both once, and keeps file order', () => {
  expect(ids(matchEntries(ENTRIES, { paths: ['src/a.ts'], texts: ['shout'] }))).toEqual(['by-path', 'by-word', 'both']);
});

test('matchEntries loads nothing when neither a path nor a keyword matches', () => {
  expect(matchEntries(ENTRIES, { paths: ['lib/x.ts'], texts: ['quiet'] })).toEqual([]);
});

const ENTRY = { id: 'demo-entry', memory: 'Say so in the report.', source: 'ADW-628', when: { keywords: ['report'] } };

test('MemoryProposal accepts no entry and a valid one, and refuses an entry with no when', () => {
  expect(MemoryProposal.safeParse({ entry: null }).success).toBe(true);
  expect(MemoryProposal.safeParse({ entry: ENTRY }).success).toBe(true);
  expect(MemoryProposal.safeParse({ entry: { ...ENTRY, when: {} } }).success).toBe(false);
  expect(MemoryProposal.safeParse({ entry: { id: 'Not Valid' } }).success).toBe(false);
  expect(MemoryProposal.safeParse({}).success).toBe(false);
});
