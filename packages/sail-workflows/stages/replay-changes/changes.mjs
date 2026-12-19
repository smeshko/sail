// Prints the changed paths a replay scores: the review's prompts and review settings files the head changes since the
// base. The rule comes from the run's own copy of the package, `$SAIL_PACKAGE`, and the guard list from its own `.sail/lib`, beside
// `$SAIL_CONFIG`, never from the pull request's workspace.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

try {
  const { replayPaths } = await import(join(process.env.SAIL_PACKAGE, 'lib', 'review', 'replay.mjs'));
  const { gateFiles } = await import(join(process.env.SAIL_PACKAGE, 'lib', 'repository.mjs'));
  const { GUARD_CODE_DIRS } = await gateFiles();
  const base = readFileSync(process.env.INPUT_BASE, 'utf8').trim();
  const diff = spawnSync('git', ['diff', '-z', '--name-only', '--no-renames', `${base}...HEAD`], { encoding: 'utf8' });
  if (diff.status !== 0) throw new Error(`diffing ${base}...HEAD failed: ${diff.stderr.trim()}`);
  const changed = diff.stdout.split('\0').filter(Boolean);
  console.log(JSON.stringify({ paths: replayPaths(changed, GUARD_CODE_DIRS) }));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
