// The bug finder's focus: which files a run reads. A pure function of the run id and the tree, so the same run id on
// the same tree reads the same files; `Math.random` is not used.
import { createHash } from 'node:crypto';

/** Where the code is: `.sail/`, and the workflow package it runs, are this repository's own code too. */
export const ROOTS = ['src/', '.sail/', 'packages/sail-workflows/'];
/** The most files one focus holds. */
export const MAX_FILES = 5;

const EXTENSIONS = ['.ts', '.mjs', '.sh'];

/** A source file a finder may read: under a root, of a code extension, no declaration, nothing of the fakes' seeds. */
const readable = (path) =>
  ROOTS.some((root) => path.startsWith(root)) &&
  EXTENSIONS.some((extension) => path.endsWith(extension)) &&
  !path.endsWith('.d.ts') &&
  !path.startsWith('.sail/fake/');

/** The `n`th number of `seed`'s sequence: the first four bytes of sha256("<seed>:<n>"). */
const draw = (seed, n) => createHash('sha256').update(`${seed}:${n}`).digest().readUInt32BE(0);

/**
 * One directory of the tree's readable files and at most MAX_FILES of them, picked by `seed`. Returns the `Focus`:
 * `{ seed, directory, files }`, with no directory and no files when the tree has none.
 */
export function pickFocus(seed, paths) {
  const byDirectory = new Map();
  for (const path of [...paths].sort()) {
    if (!readable(path)) continue;
    const directory = path.slice(0, path.lastIndexOf('/'));
    byDirectory.set(directory, [...(byDirectory.get(directory) ?? []), path]);
  }
  const directories = [...byDirectory.keys()];
  if (directories.length === 0) return { seed, directory: '', files: [] };
  const directory = directories[draw(seed, 0) % directories.length];
  const remaining = [...byDirectory.get(directory)];
  const files = [];
  for (let n = 1; files.length < MAX_FILES && remaining.length > 0; n++)
    files.push(...remaining.splice(draw(seed, n) % remaining.length, 1));
  return { seed, directory, files: files.sort() };
}
