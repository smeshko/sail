// The gate files: what `bun run verify` reads, so a pull request changing one could loosen its own check. Keep this
// literal beside EVERYTHING in scripts/affected-tests.ts and .github/workflows/verify.yml. The config and its
// workspace setup script at the end are not read by verify: they are here because they load code into the review run.
export const GATE_FILES = [
  'package.json',
  'bun.lock',
  'bunfig.toml',
  'tsconfig.json',
  'scripts/test.ts',
  'test/setup.ts',
  'test/coverage-census.test.ts',
  'biome.json',
  'scripts/full-suite.ts',
  'scripts/bun-version.ts',
  'scripts/test-watchdog.ts',
  'scripts/test-running.ts',
  // The config, whose adapters and workspace setup load code into the review run, and the script that setup runs.
  '.sail/project.yaml',
  'scripts/workspace-docs.ts',
];
export const GATE_DIRS = ['.github/'];

// The review judges a pull request by the guard its run loaded, so one changing the guard or the merge path would be
// judged by the guard it replaces. So every module the guard and the merge path import, and every script their stages
// run, must be covered too. A module or stage added to that graph must be covered here; test/sail/gate-files.test.ts
// derives the graph and fails when one isn't.
export const GUARD_FILES = [
  '.sail/lib/gate-files.mjs',
  'packages/sail-workflows/lib/permissions.ts',
  'packages/sail-workflows/lib/jev-check.mjs',
  '.sail/lib/leak-scan.mjs',
  'packages/sail-workflows/lib/memory-proposal.mjs',
  'packages/sail-workflows/lib/duplicates.mjs',
  'packages/sail-workflows/lib/gate-lock.mjs',
  'packages/sail-workflows/lib/test-failures.mjs',
  'packages/sail-workflows/lib/play.sh',
  'packages/sail-workflows/lib/play.mjs',
  'packages/sail-workflows/lib/prose.mjs',
  'packages/sail-workflows/lib/ship-criteria.mjs',
  '.sail/workflows/review/workflow.ts',
  // The replay set's command: a pull request changing it, the set, its cap or the scoring could loosen what later
  // judges a change to the review (ADW-652).
  'scripts/replay-set.ts',
  // The owner's product rules, which the judge and groom's plan stage follow: only a person changes them (ADW-611).
  '.sail/product-vision.md',
];
// Every file in these folders but a `.md` prompt or template.
export const GUARD_CODE_DIRS = [
  '.sail/workflows/review/',
  'packages/sail-workflows/lib/review/',
  'packages/sail-workflows/stages/file-follow-ups/',
  'packages/sail-workflows/stages/validate/',
  'packages/sail-workflows/stages/requirements/',
  'packages/sail-workflows/stages/commits/',
  '.sail/stages/leak-check/',
  'packages/sail-workflows/stages/review-conventions/',
  'packages/sail-workflows/stages/review-bugs/',
  'packages/sail-workflows/stages/jev-triage/',
  'packages/sail-workflows/stages/judge/',
  'packages/sail-workflows/stages/propose-memory/',
  'packages/sail-workflows/stages/criteria/',
  'packages/sail-workflows/stages/fix/',
  'packages/sail-workflows/stages/jev-fix/',
  'packages/sail-workflows/stages/check-fix/',
  'packages/sail-workflows/stages/push/',
  'packages/sail-workflows/stages/update-description/',
  'packages/sail-workflows/stages/report/',
  'packages/sail-workflows/stages/sync-base/',
  'packages/sail-workflows/stages/resolve-conflicts/',
];
// Every file in these folders. An entry of a memory steers the agent that loads it, so a change to one is a person's to
// merge (ADW-610).
export const GUARD_DIRS = [
  '.sail/memory/',
  '.sail/replay/',
  'scripts/replay/',
  // sail's shared workflow package: its code and prompts steer every repository that names it (ADR-0022).
  'packages/sail-workflows/',
  '.sail/workflows/review-light/',
  'packages/sail-workflows/stages/merge/',
  'packages/sail-workflows/stages/hand-over/',
  'packages/sail-workflows/stages/gate-files/',
  'packages/sail-workflows/stages/replay-changes/',
  'packages/sail-workflows/stages/set-replay/',
];

export function isGateFile(path) {
  return (
    GATE_FILES.includes(path) ||
    GATE_DIRS.some((dir) => path.startsWith(dir)) ||
    GUARD_FILES.includes(path) ||
    GUARD_DIRS.some((dir) => path.startsWith(dir)) ||
    (GUARD_CODE_DIRS.some((dir) => path.startsWith(dir)) && !path.endsWith('.md')) ||
    ['.gitignore', 'biome.json', 'biome.jsonc'].includes(path.split('/').at(-1))
  );
}
