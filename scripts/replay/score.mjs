// The set replay's arithmetic: the estimate, the cap's verdicts and the three scores, and the lines the command prints.

/** Dollars as the replay prints them. */
export const usd = (n) => `$${n.toFixed(4)}`;

/** What the replay would spend: every entry's recorded cost, once per trial. */
export const estimate = (entries, trials) => entries.reduce((sum, entry) => sum + entry.recorded.costUsd, 0) * trials;

/** Whether the estimate passes the cap. */
export const overEstimate = (estimated, cap) => estimated > cap;

/** What is left of the cap after `spent`, never below zero. */
export const remaining = (cap, spent) => Math.max(0, cap - spent);

/**
 * The verdicts of a review stage whose output holds them only in text or numbers, which the agreement key leaves out,
 * for expected agreement to compare too. jev-fix says every targeted finding is a clear yes, from its `clearYes`, by
 * asking and leaving its note empty. Every other stage: none.
 */
export function verdicts(stage, output) {
  if (stage !== 'jev-fix' || typeof output !== 'object' || output === null) return {};
  return { clear: output.asked === true && output.note === '' };
}

/**
 * The three scores of `results` (`{ id, outcome, costUsd, agrees }` per trial): expected agreement, pass rate, and the
 * dollars one review run's replayed stages cost: the spend over the trials per entry and the distinct source runs. A
 * hand-built entry, whose `runId` starts `synthetic-`, came from no review run, so it counts as none.
 */
export function score(entries, results, trials) {
  const runs = new Set(entries.map((entry) => entry.runId).filter((runId) => !runId.startsWith('synthetic-'))).size;
  const spent = results.reduce((sum, result) => sum + result.costUsd, 0);
  return {
    agreement: { agreeing: results.filter((result) => result.agrees).length, total: results.length },
    passRate: {
      passing: results.filter((result) => result.outcome === 'done' || result.outcome === 'passed').length,
      total: results.length,
    },
    perRun: { usd: runs === 0 ? 0 : spent / trials / runs, runs },
  };
}

const percent = (part, total) => (total === 0 ? 0 : Math.round((part / total) * 100));

/** The three score lines. */
export function formatScores({ agreement, passRate, perRun }) {
  return [
    `agreement ${agreement.agreeing}/${agreement.total} (${percent(agreement.agreeing, agreement.total)}%)`,
    `pass rate ${passRate.passing}/${passRate.total} (${percent(passRate.passing, passRate.total)}%)`,
    `$ per run ${usd(perRun.usd)} (${perRun.runs} ${perRun.runs === 1 ? 'run' : 'runs'})`,
  ];
}

/** The last line of a replay that is not clean. `which`: `would pass the cap`, `passed the cap` or `cannot finish`. */
export const notClean = (which, detail) => `replay: not clean: ${which}: ${detail}`;
