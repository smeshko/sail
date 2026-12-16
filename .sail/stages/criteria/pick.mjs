// Prints the criteria that apply to the paths changed since the base. The criteria files come from the run's own `.sail/`,
// beside `$SAIL_CONFIG`, never from the pull request's editable workspace; a missing `expertise/` folder picks nothing.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { matches, parseCriteriaFile, pickCriteria } from './criteria.mjs';

try {
  const base = readFileSync(process.env.INPUT_BASE, 'utf8').trim();
  const diff = spawnSync('git', ['diff', '-z', '--name-only', '--no-renames', `${base}...HEAD`], { encoding: 'utf8' });
  if (diff.status !== 0) throw new Error(`diffing ${base}...HEAD failed: ${diff.stderr.trim()}`);
  const changed = diff.stdout.split('\0').filter(Boolean);
  const dir = join(dirname(process.env.SAIL_CONFIG), 'expertise');
  const names = existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => name.endsWith('.md'))
        .sort()
    : [];
  const files = names.map((name) =>
    parseCriteriaFile(readFileSync(join(dir, name), 'utf8'), `.sail/expertise/${name}`),
  );
  const picked = pickCriteria(files, changed, matches);
  console.error(`criteria: ${picked.criteria.length} from ${picked.files.length} files`);
  console.log(JSON.stringify({ changed: changed.length, ...picked }));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
