// A memory: `.sail/memory/<name>.yaml`, the entries an agent step loads into its prompt when they match the call.
// readMemory() reads and validates the file, changedPaths() lists the files a patch changes, and matchEntries() picks
// the entries a call's paths and bindings load, in file order.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { matchesGlob } from '../sdk/globs';
import { MEMORY_NAME } from '../sdk/steps';

const text = z.string().min(1);

export const Entry = z
  .object({
    id: z.string().regex(MEMORY_NAME, 'must be lowercase letters, digits and hyphens'),
    memory: text,
    when: z
      .object({ paths: z.array(text).optional(), keywords: z.array(text).optional() })
      .strict()
      .refine(({ paths = [], keywords = [] }) => paths.length + keywords.length > 0, {
        message: 'when needs at least one path glob or keyword',
      }),
    source: text,
  })
  .strict();

export type MemoryEntry = z.infer<typeof Entry>;

/** The optional field of a step's own output that carries a proposed entry; the engine takes it out before the output is checked. */
export const MEMORY_ENTRY_FIELD = 'memoryEntry';

/** The file a proposed entry is left in, in the call's `$STAGE_OUT`. */
export const MEMORY_PROPOSAL_FILE = 'memory-proposal.json';

const File = z.object({ entries: z.array(Entry) }).strict();

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Whether `real` is `root` or inside it. */
function isWithin(root: string, real: string): boolean {
  const rel = relative(root, real);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Reads `<sailDir>/memory/<name>.yaml`: a regular file whose real path is inside `sailDir`, a mapping with `entries`.
 * `path` is relative to the workspace, the directory that holds `.sail/`. A refusal's message starts with the file.
 */
export function readMemory(
  sailDir: string,
  name: string,
): { path: string; entries: MemoryEntry[] } | { message: string } {
  const file = join(sailDir, 'memory', `${name}.yaml`);
  const path = relative(dirname(sailDir), file).split(sep).join('/');
  const refused = (why: string) => ({ message: `memory file ${path} ${why}` });
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isFile()) {
      return refused(stat === undefined ? "doesn't exist" : 'is not a regular file');
    }
    const real = realpathSync(file);
    if (!isWithin(realpathSync(sailDir), real)) return refused('is outside .sail/');
    let parsed: unknown;
    try {
      parsed = Bun.YAML.parse(readFileSync(real, 'utf8'));
    } catch (error) {
      return refused(`can't be parsed: ${messageOf(error)}`);
    }
    const checked = File.safeParse(parsed);
    if (!checked.success) {
      const problems = checked.error.issues.map(
        (issue) => `${issue.path.length === 0 ? 'entries' : issue.path.join('.')}: ${issue.message}`,
      );
      return refused(`is invalid: ${problems.join('; ')}`);
    }
    const seen = new Set<string>();
    for (const { id } of checked.data.entries) {
      if (seen.has(id)) return refused(`is invalid: duplicate id '${id}'`);
      seen.add(id);
    }
    return { path, entries: checked.data.entries };
  } catch (error) {
    return refused(`can't be read: ${messageOf(error)}`);
  }
}

/**
 * A path after `prefix` as a header writes it, as two groups: C-quoted, as git quotes a name holding a non-ASCII byte,
 * a tab or a quote, then bare.
 */
const name = (prefix: string, bare = '(.+)'): string => String.raw`(?:"${prefix}((?:[^"\\]|\\.)*)"|${prefix}${bare})`;

const PATCH_LINES: readonly RegExp[] = [
  new RegExp(`^diff --git ${name('a/')} ${name('b/')}$`),
  new RegExp(`^--- ${name('a/', '(.+?)')}\t?$`),
  new RegExp(String.raw`^\+\+\+ ${name('b/', '(.+?)')}\t?$`),
  new RegExp(`^rename from ${name('')}$`),
  new RegExp(`^rename to ${name('')}$`),
];

const ESCAPES: Readonly<Record<string, number>> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };

/** A C-quoted name's text, its octal escapes read as UTF-8 bytes; a name with no quotes is as it is. */
function unquote(name: string, quoted: boolean): string {
  if (!quoted) return name;
  const bytes: number[] = [];
  for (let at = 0; at < name.length; at += 1) {
    const char = name[at] ?? '';
    if (char !== '\\') {
      bytes.push(...Buffer.from(char, 'utf8'));
      continue;
    }
    const octal = /^[0-7]{3}/.exec(name.slice(at + 1));
    if (octal !== null) {
      bytes.push(Number.parseInt(octal[0], 8));
      at += 3;
    } else {
      const next = name[at + 1] ?? '';
      bytes.push(...(ESCAPES[next] === undefined ? Buffer.from(next, 'utf8') : [ESCAPES[next]]));
      at += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** The unique paths a patch changes, in the order it names them: `/dev/null` is no path, and a C-quoted one is unquoted. */
export function changedPaths(patch: string): string[] {
  const found = new Set<string>();
  for (const line of patch.split('\n')) {
    for (const pattern of PATCH_LINES) {
      const match = pattern.exec(line);
      if (match === null) continue;
      const paths = match.slice(1).flatMap((path, at) => (path === undefined ? [] : [unquote(path, at % 2 === 0)]));
      for (const path of paths) if (path !== '/dev/null') found.add(path);
      break;
    }
  }
  return [...found];
}

/** The entries, in file order, with a path glob matching one of `paths` or a keyword inside one of `texts`, in any case. */
export function matchEntries(
  entries: readonly MemoryEntry[],
  { paths, texts }: { paths: readonly string[]; texts: readonly string[] },
): MemoryEntry[] {
  const lowered = texts.map((value) => value.toLowerCase());
  return entries.filter(({ when }) => {
    const byPath = when.paths !== undefined && paths.some((path) => matchesGlob(path, when.paths ?? []));
    const byWord =
      when.keywords !== undefined &&
      when.keywords.some((keyword) => lowered.some((value) => value.includes(keyword.toLowerCase())));
    return byPath || byWord;
  });
}
