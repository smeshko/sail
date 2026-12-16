// The changed definition of a replay: a copy of the run's own `.sail/` with only the named files laid over it.
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * Copies `baseDir` (a `.sail/`) to `outDir`, then lays each of `paths` (repository paths under `.sail/`) over it: what
 * `read(path)` returns is written, and `null` removes the file. A path outside `.sail/` or holding `..` is refused.
 */
export function layDefinition(baseDir, paths, read, outDir) {
  for (const path of paths) {
    if (!path.startsWith('.sail/') || path.split('/').includes('..'))
      throw new Error(`${path} is not a file of .sail/`);
  }
  cpSync(baseDir, outDir, { recursive: true });
  for (const path of paths) {
    const target = join(outDir, path.slice('.sail/'.length));
    const text = read(path);
    if (text === null) {
      rmSync(target, { force: true });
      continue;
    }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
}
