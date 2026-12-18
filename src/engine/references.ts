// Reads which files a `.sail/` file references, for `sail check` and the gate-file test.
//
// The path forms it recognises are the convention a script's helpers follow, so a reference outside them is invisible:
//   .ts/.mjs/.js  `import … from './x'`, `import './x'`, `import('./x')` (tries '', .ts, .mjs, .js, /index.ts),
//                 `run: './x.sh'` (relative to the file),
//                 `join(dirname(process.env.SAIL_CONFIG), 'lib', 'x')` and `…, 'lib/x')` (under `<sailDir>/lib`)
//   .sh           `$(dirname "$0")/x` (relative to the file),
//                 `…SAIL_CONFIG…)/lib/x` and `$sail_dir/lib/x` (under `<sailDir>/lib`)
//                 where `x` may hold `/` and `..`, as in `$(dirname "$0")/../helpers/x.sh`
// With a workflow package given, also:
//   .ts/.mjs/.js  `import … from '<name>/x'` (tries '', .ts, .mjs, .js, /index.ts, under the package),
//                 `join(process.env.SAIL_PACKAGE, 'lib', 'x')` and `…, 'lib/x')` (under `<package>/lib`)
//   .sh           `${SAIL_PACKAGE…}/lib/x` and `$SAIL_PACKAGE/lib/x` (under `<package>/lib`)
// A reference that resolves to no file is a problem on the referencing file, never a throw. One that resolves to a
// directory, as `cd "$(dirname "$0")/.."` does, references no file and is skipped.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DefinitionProblem } from './definitions';

export interface References {
  /** Absolute paths. */
  files: string[];
  problems: DefinitionProblem[];
}

const SOURCE_FILE = /\.(?:ts|mjs|js)$/;

/** A workflow package as a reference reads it: its npm name and its absolute directory. */
export interface ReferencedPackage {
  name: string;
  dir: string;
}

function resolveImport(from: string, spec: string): string | undefined {
  return resolveFrom(join(dirname(from), spec));
}

function resolveFrom(base: string): string | undefined {
  return ['', '.ts', '.mjs', '.js', '/index.ts']
    .map((ext) => base + ext)
    .find((path) => SOURCE_FILE.test(path) && existsSync(path));
}

export function references(file: string, sailDir: string, pkg?: ReferencedPackage): References {
  const text = readFileSync(file, 'utf8');
  const files: string[] = [];
  const problems: DefinitionProblem[] = [];
  const missing = (what: string) => problems.push({ file, message: `references ${what}, which resolves to no file` });
  const add = (path: string) => {
    if (!existsSync(path)) missing(path);
    else if (statSync(path).isFile()) files.push(path);
  };
  const lib = (name: string) => add(join(sailDir, 'lib', name));
  const packageLib = (name: string) => pkg !== undefined && add(join(pkg.dir, 'lib', name));
  if (SOURCE_FILE.test(file)) {
    for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^import\s+)['"](\.[^'"]*)['"]/gm)) {
      const found = resolveImport(file, m[1] as string);
      if (found) files.push(found);
      else missing(m[1] as string);
    }
    for (const m of text.matchAll(/\brun:\s*'(\.\/[^']+)'/g)) add(join(dirname(file), m[1] as string));
    for (const m of text.matchAll(/join\(dirname\(process\.env\.SAIL_CONFIG\),\s*'lib',\s*'([\w.-]+)'\)/g)) {
      lib(m[1] as string);
    }
    for (const m of text.matchAll(/join\(dirname\(process\.env\.SAIL_CONFIG\),\s*'lib\/([\w.-]+)'\)/g)) {
      lib(m[1] as string);
    }
    if (pkg !== undefined) {
      for (const m of text.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|^import\s+)['"]([^'"]*)['"]/gm)) {
        const spec = m[1] as string;
        if (!spec.startsWith(`${pkg.name}/`)) continue;
        const found = resolveFrom(join(pkg.dir, spec.slice(pkg.name.length + 1)));
        if (found) files.push(found);
        else missing(spec);
      }
      for (const m of text.matchAll(/join\(process\.env\.SAIL_PACKAGE,\s*'lib',\s*'([\w.-]+)'\)/g))
        packageLib(m[1] as string);
      for (const m of text.matchAll(/join\(process\.env\.SAIL_PACKAGE,\s*'lib\/([\w.-]+)'\)/g))
        packageLib(m[1] as string);
    }
  }
  if (file.endsWith('.sh')) {
    for (const m of text.matchAll(/\$\(dirname "\$0"\)\/([\w./-]+)/g)) add(join(dirname(file), m[1] as string));
    for (const m of text.matchAll(/(?:SAIL_CONFIG[^\n]*\)|\$sail_dir)\/lib\/([\w./-]+)/g)) lib(m[1] as string);
    for (const m of text.matchAll(/\$\{?SAIL_PACKAGE(?::\?)?\}?\/lib\/([\w./-]+)/g)) packageLib(m[1] as string);
  }
  return { files, problems };
}

/**
 * `entries` and every file they reach, absolute and in no set order. A file `stop` accepts is neither read nor kept.
 * With `pkg`, the references into the workflow package are followed too.
 */
export function reachFiles(
  entries: string[],
  sailDir: string,
  stop: (file: string) => boolean = () => false,
  pkg?: ReferencedPackage,
): References {
  const seen = new Set<string>();
  const problems: DefinitionProblem[] = [];
  const queue = [...entries];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file) || stop(file)) continue;
    seen.add(file);
    const found = references(file, sailDir, pkg);
    queue.push(...found.files);
    problems.push(...found.problems);
  }
  return { files: [...seen], problems };
}
