// hotfix-changes: review-light's guard for a pull request labelled `hotfix`, in code. Reads what the pull request changes
// against its base up to a named head and fails when it misses the ship criteria's size or paths (packages/sail-workflows/lib/ship-criteria.mjs).
// The light review calls it before any reviewer and again on the head about to merge, as it does `prose-changes`.
import { script, value, z } from 'sail';
import { PullRequestRef } from '../../../../stages/file-follow-ups/stage';

export const HotfixChanges = z.object({
  ok: z.boolean(),
  /** Every path the pull request changes. */
  paths: z.array(z.string()),
  /** The files and the changed lines outside `test/`. */
  files: z.number().int(),
  lines: z.number().int(),
  /** Each criterion the change misses, as a sentence. */
  missed: z.array(z.string()),
});

/** The paths a hotfix may not change, each with why, when the builder was given the repository's own list. */
const ExcludedPaths = z.array(z.object({ path: z.string(), why: z.string() }));

export const hotfixChanges = script('hotfix-changes', {
  run: './run.sh',
  ports: ['codehost'],
  consumes: {
    pr: value(PullRequestRef),
    headSha: value(z.string()),
    shipExcluded: value(ExcludedPaths).optional(),
  },
  output: HotfixChanges,
  exitCodes: { passed: [0], failed: [1] },
});
