// The ship criteria a diff can show: its size and the paths it touches. The hotfix workflow's `ship-criteria` stage and
// review-light's `hotfix-changes` stage import it, so the rule is written once, as lib/prose.mjs is for the chore. The
// gate files are the repository's (its `.sail/lib/gate-files.mjs`), handed in by each stage.

export const MAX_FILES = 3;
export const MAX_LINES = 100;

// A path ending in `/` is a folder. Each entry's `why` is the ruling's own words for the group. A retune is one edit here;
// test/sail/ship-criteria.test.ts fails when a literal path no longer exists.
export const EXCLUDED = [
  { path: 'schemas/', why: 'no change to schemas' },
  ...[
    'src/engine/schemas.ts',
    'src/engine/run-header.ts',
    'src/engine/journal.ts',
    'src/engine/config.ts',
    'src/engine/run-dir.ts',
    'src/engine/result.ts',
    'src/watch/registry.ts',
    'src/watch/queue-store.ts',
    'src/events/types.ts',
    'src/events/summary.ts',
  ].map((path) => ({ path, why: 'no change to on-disk state' })),
  ...['src/sdk/', 'types/'].map((path) => ({ path, why: 'no change to the SDK or its types' })),
  ...['package.json', 'bun.lock'].map((path) => ({ path, why: 'no change to dependencies' })),
  ...[
    'src/engine/permissions/',
    'src/engine/redact.ts',
    'src/engine/untrusted.ts',
    'src/engine/budget.ts',
    'src/engine/env-allowlist.ts',
    'packages/sail-workflows/lib/permissions.ts',
    // The harness adapters' code that decides every tool call against a step's permissions.
    'src/adapters/claude-code/gate.ts',
    'src/adapters/claude-code/tool-call.ts',
    'src/adapters/claude-code/command-check.ts',
    'src/adapters/pi/gate.ts',
    'src/adapters/pi/tool-call.ts',
  ].map((path) => ({ path, why: 'no change to permissions or guardrails' })),
];

/** Whether `path` is under `test/`. */
export function isTest(path) {
  return path.startsWith('test/');
}

/**
 * Reads the output of `git diff --numstat --no-renames -z`: `added\tdeleted\tpath\0` per file, `-` for both counts of a
 * binary file.
 */
export function parseNumstat(text) {
  const changes = [];
  for (const entry of text.split('\0')) {
    if (entry === '') continue;
    const [added, deleted, ...rest] = entry.split('\t');
    const binary = added === '-' || deleted === '-';
    changes.push({
      path: rest.join('\t'),
      added: binary ? 0 : Number(added),
      deleted: binary ? 0 : Number(deleted),
      binary,
    });
  }
  return changes;
}

function excludedReason(path, isGateFile, excluded) {
  for (const entry of excluded) {
    const hit = entry.path.endsWith('/') ? path.startsWith(entry.path) : path === entry.path;
    if (hit) return entry.why;
  }
  return isGateFile(path) ? 'no change to a gate file' : null;
}

/**
 * Judges `changes` ({ path, added, deleted, binary }): `files` and `lines` count the paths outside `test/`. `isGateFile`
 * is the repository's guard: a path it names misses the criteria. `excluded` is the paths a hotfix may not change,
 * sail's `EXCLUDED` unless the builder was given the repository's own.
 */
export function shipCheck(changes, isGateFile, excluded = EXCLUDED) {
  const outside = changes.filter((change) => !isTest(change.path));
  const files = outside.length;
  const lines = outside.reduce((sum, change) => sum + change.added + change.deleted, 0);
  const missed = [];
  if (files > MAX_FILES) missed.push(`at most ${MAX_FILES} files outside tests: it changes ${files}`);
  if (lines > MAX_LINES) missed.push(`at most ${MAX_LINES} changed lines outside tests: it changes ${lines}`);
  for (const change of outside) {
    if (change.binary) missed.push(`no binary file outside tests: ${change.path}`);
  }
  for (const change of changes) {
    const why = excludedReason(change.path, isGateFile, excluded);
    if (why !== null) missed.push(`${why}: ${change.path}`);
  }
  return { ok: missed.length === 0, paths: changes.map((change) => change.path), files, lines, missed };
}
