// What a package script reads of the repository it runs for, with sail's own value where the repository gives none: its
// guard lists, from its `.sail/lib/gate-files.mjs` beside `$SAIL_CONFIG` (a repository without one has no gate file), and
// the values a builder binds when they are not sail's (lib/builder.ts's `bindings()`), each from its `$INPUT_<NAME>`.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** sail's own label for a ticket or pull request left to a person. */
export const NEEDS_HUMAN = 'needs-human';

/** sail's own base branch, the one its pull requests go into. */
export const STAGING = 'staging';

/**
 * The repository's guard lists: `isGateFile(path)` and `GUARD_CODE_DIRS`. Never from the pull request's editable
 * workspace: from the run's own `.sail/lib`, or none when the repository keeps no `gate-files.mjs`.
 */
export async function gateFiles(config = process.env.SAIL_CONFIG) {
  const file = join(dirname(config), 'lib', 'gate-files.mjs');
  if (!existsSync(file)) return { isGateFile: () => false, GUARD_CODE_DIRS: [] };
  return import(pathToFileURL(file).href);
}

/** The binding `name` as its file holds it, or undefined when it is not bound. */
function bound(name) {
  const path = process.env[`INPUT_${name.toUpperCase()}`];
  return path ? readFileSync(path, 'utf8') : undefined;
}

/** The label a ticket or pull request left to a person carries: the bound `needsHuman`, or `needs-human`. */
export function needsHuman() {
  return bound('needsHuman')?.trim() || NEEDS_HUMAN;
}

/** The labels by role the builder renamed, from the bound `labelRoles`: `{}` when none is. */
export function renamedLabels() {
  const text = bound('labelRoles');
  return text === undefined ? {} : JSON.parse(text);
}

/** The paths a hotfix may not change: the bound `shipExcluded`, or `fallback`, sail's list. */
export function shipExcluded(fallback) {
  const text = bound('shipExcluded');
  return text === undefined ? fallback : JSON.parse(text);
}

/** The branch pull requests go into and branches are compared with: the bound `baseBranch`, or `staging`. */
export function baseBranch() {
  return bound('baseBranch')?.trim() || STAGING;
}
