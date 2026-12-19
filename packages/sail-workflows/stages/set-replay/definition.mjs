// The changed definition of a replay: a copy of the run's own `.sail/` and of its workflow package, with only the named
// files laid over them.
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Copies each source folder to its repository path under `outRoot`, then lays each of `paths` (repository paths under
 * one of the sources' paths) over it: what `read(path)` returns is written, and `null` removes the file. `sources` maps a
 * repository path ending in `/`, such as `.sail/`, to the folder it is copied from. A path under none of them, or holding
 * `..`, is refused.
 */
export function layDefinition(sources, paths, read, outRoot) {
  const prefixes = Object.keys(sources);
  for (const path of paths) {
    if (!prefixes.some((prefix) => path.startsWith(prefix)) || path.split('/').includes('..'))
      throw new Error(`${path} is not a file of ${prefixes.join(' or ')}`);
  }
  for (const [prefix, from] of Object.entries(sources)) cpSync(from, join(outRoot, prefix), { recursive: true });
  for (const path of paths) {
    const target = join(outRoot, path);
    const text = read(path);
    if (text === null) {
      rmSync(target, { force: true });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}
