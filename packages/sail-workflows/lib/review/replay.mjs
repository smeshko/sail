// The review's replay rules, as pure functions: which changed paths start a replay, how two sets of scores compare, and
// what makes a replay clean. The replay-changes and set-replay stages call them from the run's own copy of the workflow
// package, `$SAIL_PACKAGE`.
export const SETTINGS_FILES = ['.sail/workflows/review/settings.json', '.sail/workflows/review-light/settings.json'];

/** The folders holding the review's own stages: in `.sail/`, and in sail's workflow package. */
const REVIEW_STAGES = ['.sail/workflows/review/stages/', 'packages/sail-workflows/workflows/review/stages/'];

/** The folders holding shared stages: in `.sail/`, and in sail's workflow package. */
const SHARED_STAGES = ['.sail/stages/', 'packages/sail-workflows/stages/'];

/** Whether `path` is a `.md` directly in a folder that holds a review stage. */
function isStagePrompt(path, guardCodeDirs) {
  if (!path.endsWith('.md')) return false;
  const folder = path.slice(0, path.lastIndexOf('/') + 1);
  const own = REVIEW_STAGES.find((stages) => folder.startsWith(stages));
  if (own !== undefined) return folder.slice(own.length).split('/').length === 2;
  return SHARED_STAGES.some((stages) => folder.startsWith(stages)) && guardCodeDirs.includes(folder);
}

/**
 * The changed paths that start a replay, in the order given: a `.md` directly in a stage folder of the review
 * (`guardCodeDirs` is the guard's own list of them) or one of the review's two settings files.
 */
export function replayPaths(changed, guardCodeDirs) {
  return changed.filter((path) => SETTINGS_FILES.includes(path) || isStagePrompt(path, guardCodeDirs));
}

/** The names of the scores that dropped: a lower agreement or pass rate however small, $ per run only past the margin. */
export function compareScores(base, changed, costMarginPercent) {
  const dropped = [];
  if (changed.agreement < base.agreement) dropped.push('agreement');
  if (changed.passRate < base.passRate) dropped.push('pass rate');
  if (changed.costPerRun > base.costPerRun * (1 + costMarginPercent / 100)) dropped.push('$ per run');
  return dropped;
}

/** A replay with no clean result: `reason` says why, and no score is reported. */
export function notClean(paths, limits, reason, spentUsd = null) {
  return {
    paths,
    clean: false,
    reason,
    base: null,
    changed: null,
    dropped: [],
    costMarginPercent: limits.costMarginPercent,
    capUsd: limits.capUsd,
    spentUsd,
  };
}

const scoresOf = ({ agreement, passRate, costPerRun }) => ({ agreement, passRate, costPerRun });
const dollars = (n) => `$${n.toFixed(2)}`;

/**
 * The replay's result from the two scorings (`{ agreement, passRate, costPerRun, spentUsd }` each): not clean when the two
 * together spent more than the cap, else both scores and what dropped.
 */
export function replayOutcome({ paths, base, changed, limits }) {
  const spent = base.spentUsd + changed.spentUsd;
  if (spent > limits.capUsd)
    return notClean(
      paths,
      limits,
      `the replays spent ${dollars(spent)}, over the cap of ${dollars(limits.capUsd)}`,
      spent,
    );
  return {
    paths,
    clean: true,
    reason: null,
    base: scoresOf(base),
    changed: scoresOf(changed),
    dropped: compareScores(base, changed, limits.costMarginPercent),
    costMarginPercent: limits.costMarginPercent,
    capUsd: limits.capUsd,
    spentUsd: spent,
  };
}
