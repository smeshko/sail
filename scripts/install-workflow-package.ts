// Installs a versioned snapshot of sail's shared workflow package into the machine directory, as
// `<machine dir>/packages/sail-workflows@<version>/`, where another repository's config can point at it (ADR-0022).
// An identical snapshot of the version is left as it is, and a different one is refused: each change to the package
// raises its version.
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { machineDir } from '../src/engine/machine-dir';

const SKIPPED = new Set(['node_modules', '.git']);

/** The sorted relative paths of every file under `dir`, less `node_modules` and `.git`, as `copyWorkflowPackage` does. */
export function packageSnapshot(dir: string): string[] {
  const found: string[] = [];
  const walk = (folder: string, prefix: string) => {
    for (const entry of new Bun.Glob('*').scanSync({ cwd: folder, onlyFiles: false, dot: true })) {
      if (SKIPPED.has(entry)) continue;
      const path = join(folder, entry);
      if (statSync(path).isDirectory()) walk(path, `${prefix}${entry}/`);
      else found.push(`${prefix}${entry}`);
    }
  };
  walk(dir, '');
  return found.sort();
}

export type Installed = { installed: string } | { unchanged: string } | { refused: string };

/** The first path where `a` and `b` differ: in the files each holds, or in a file's bytes. `undefined` when identical. */
function firstDifference(a: string, b: string): string | undefined {
  const left = packageSnapshot(a);
  const right = packageSnapshot(b);
  for (const path of new Set([...left, ...right].sort())) {
    if (!left.includes(path) || !right.includes(path)) return path;
    if (!readFileSync(join(a, path)).equals(readFileSync(join(b, path)))) return path;
  }
  return undefined;
}

/** Copies the package at `source` to `<machine>/packages/<name>@<version>/`, unless that holds it already. */
export function installWorkflowPackage(source: string, machine: string): Installed {
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8')) as { name: string; version: string };
  const target = join(machine, 'packages', `${manifest.name}@${manifest.version}`);
  if (existsSync(target)) {
    const path = firstDifference(source, target);
    return path === undefined
      ? { unchanged: target }
      : { refused: `${target} holds another snapshot of ${manifest.version}: ${path} differs; raise the version` };
  }
  mkdirSync(dirname(target), { recursive: true });
  // Copied beside the target and renamed into place, so a half-copied snapshot is never the one found.
  const staging = join(dirname(target), `.${basename(target)}.${process.pid}`);
  rmSync(staging, { recursive: true, force: true });
  cpSync(source, staging, { recursive: true, filter: (path) => !SKIPPED.has(basename(path)) });
  renameSync(staging, target);
  return { installed: target };
}

/** Installs the package beside this script into the machine directory `env` names. Returns the exit code. */
export function main(
  env: Readonly<Record<string, string | undefined>>,
  source: string = resolve(import.meta.dir, '..', 'packages', 'sail-workflows'),
): number {
  const result = installWorkflowPackage(source, machineDir(env));
  if ('refused' in result) {
    console.error(`install-workflow-package: ${result.refused}`);
    return 1;
  }
  console.log(
    'installed' in result
      ? `install-workflow-package: installed ${result.installed}`
      : `install-workflow-package: ${result.unchanged} is already installed`,
  );
  return 0;
}

if (import.meta.main) process.exit(main(process.env));
