// A memory: `.sail/memory/<name>.yaml`, the entries an agent step loads into its prompt when they match the call.
// readMemory() reads and validates the file, changedPaths() lists the files a patch changes, and matchEntries() picks
// the entries a call's paths and bindings load, in file order.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { z } from 'zod';
import { matchesGlob } from '../sdk/globs';
import { MEMORY_NAME } from '../sdk/steps';

const text = z.string().min(1);

const Entry = z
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

const PATCH_LINES: readonly RegExp[] = [
  /^diff --git a\/(.+) b\/(.+)$/,
  /^--- a\/(.+?)\t?$/,
  /^\+\+\+ b\/(.+?)\t?$/,
  /^rename from (.+)$/,
  /^rename to (.+)$/,
];

/** The unique paths a patch changes, in the order it names them: `/dev/null` is no path. */
export function changedPaths(patch: string): string[] {
  const found = new Set<string>();
  for (const line of patch.split('\n')) {
    for (const pattern of PATCH_LINES) {
      const match = pattern.exec(line);
      if (match === null) continue;
      for (const path of match.slice(1)) if (path !== undefined && path !== '/dev/null') found.add(path);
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
