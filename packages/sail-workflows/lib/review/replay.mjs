// The review's replay rules, as pure functions: which changed paths start a replay, how two sets of scores compare, and
// what makes a replay clean, and when a clean replay stands in for a person on a change whose only gate files are the
// review's settings files. The replay-changes, set-replay and gate-files stages call them from the run's own copy of the
// workflow package, `$SAIL_PACKAGE`.
export const SETTINGS_FILES = ['.sail/workflows/review/settings.json', '.sail/workflows/review-light/settings.json'];

// The settings files a replay entry reads: every entry of `.sail/replay/` is a review call, and a set replay takes its
// thresholds from its entry's workflow alone, so a review-light settings change leaves both scores alike and never merges
// on them until review-light has entries.
const REPLAYED_SETTINGS_FILES = ['.sail/workflows/review/settings.json'];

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

/**
 * Why a pull request whose head touches `touched` gate files goes to a person, or `null` when it may merge. Only a change
 * whose gate files are all settings files a replay entry reads (the review's own), each scored by a clean replay with
 * nothing dropped on the head about to merge (`headSha`, against `replayedHead`), may merge.
 */
export function gateHandOver({ touched, replay, headSha, replayedHead }) {
  if (touched.length === 0) return null;
  const head = `the pull request changes gate files: ${touched.join(', ')}`;
  const end = '; a person merges it';
  if (touched.some((path) => !SETTINGS_FILES.includes(path))) return `${head}${end}`;
  if (touched.some((path) => !REPLAYED_SETTINGS_FILES.includes(path)))
    return `${head}, which no replay entry reads${end}`;
  if (!replay || touched.some((path) => !replay.paths.includes(path))) return `${head}, which no replay scored${end}`;
  if (!replay.clean) return `${head}, and has no clean replay: ${replay.reason}${end}`;
  if (replay.dropped.length > 0) return `${head}, and its replay dropped ${replay.dropped.join(', ')}${end}`;
  if (headSha !== replayedHead)
    return `${head}, and its head moved to ${headSha.slice(0, 7)} since the replay ran on ${replayedHead.slice(0, 7)}${end}`;
  return null;
}
