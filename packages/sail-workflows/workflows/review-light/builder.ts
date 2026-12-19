// review-light: a pull request labelled `review-light` in, merged out, for one that changes prose alone, such as a chore's,
// or one labelled `hotfix` that meets the ship criteria's size and paths, such as a hotfix's.
// A script, `prose-changes`, checks first that every file it changes is prose (packages/sail-workflows/lib/prose.mjs); on a pull request
// labelled `hotfix`, `hotfix-changes` checks the ship criteria instead (packages/sail-workflows/lib/ship-criteria.mjs). One that fails is
// sent on to the full review (`reroute`: `review-light` off, `factory` on, its comment saying why) and this run ends
// completed, since nothing failed. Otherwise the shared review runs with the conventions reviewer, and for a hotfix the bugs reviewer too, and no demonstration:
// validation, the leak check, those reviewers and the judge, fix rounds, push, the report and the landing loop are the full
// review's own (packages/sail-workflows/lib/review/review.ts). Fix rounds run on the builder profile and may commit code, so the check
// runs again on the head about to merge, before the gate-files check.
// A pull request that changes a gate file is handed to a human before any merge, as the full review does. With
// `merge: false`, as in the full review, nothing lands: a person merges once the label is swapped for `reviewed`.
// A pull request that changes a review prompt or review settings file also has the replay set scored under the base and the changed definition, shown in the report; a clean one with no score dropped lets a change whose only gate files are review settings files merge.
import { workflow } from 'sail';
import { pr } from 'sail/intakes';
import { builderRun, builderSettings, workflowConventions } from '../../lib/builder';
import { mergeOption, type ReviewArguments, review } from '../../lib/review/review';
import { Settings } from '../../lib/review/schemas';
import { reviewBugs } from '../../stages/review-bugs/stage';
import { reviewConventions } from '../../stages/review-conventions/stage';
import { proseChanges } from './stages/01-prose-changes/stage';
import { reroute } from './stages/02-reroute/stage';
import { hotfixChanges } from './stages/03-hotfix-changes/stage';

/**
 * The review-light workflow for a repository's arguments, the same as review's: its designation label is the
 * `review-light` label, the full review's the `factory` label, and a pull request labelled with the `hotfix` label is
 * checked against the ship criteria.
 */
export function reviewLight(args: ReviewArguments = {}) {
  const settings = builderSettings(args);
  /** The designation label of this review. */
  const LABEL = settings.labels['review-light'];
  /** The label of the full review, which takes a pull request that is not prose. */
  const FULL = settings.labels.factory;
  const HOTFIX = settings.labels.hotfix.toLowerCase();
  return workflow(
    'review-light',
    {
      intake: pr,
      version: 9,
      settings: Settings,
      watch: { every: '5m', label: LABEL },
      maxConcurrentRuns: 2,
      description:
        'check a pull request changes prose alone, or a hotfix meets the ship criteria, then validate, leak-check, review conventions, judge, fix, merge',
      ...workflowConventions(settings),
    },
    async (given) => {
      const run = builderRun(given, settings);
      const pullRequest = { number: run.input.number, url: run.input.url };
      /** Checks the head is prose alone: what a reroute ends the run with, or nothing. */
      const checkProse = async (headSha: string) => {
        const prose = await run.stage(proseChanges, { pr: pullRequest, headSha });
        if (prose.outcome !== 'failed') return undefined;
        const { outside } = prose.output;
        await run.stage(reroute, { pr: pullRequest, from: LABEL, to: FULL, outside });
        return { rerouted: outside };
      };

      /** Checks the head of a hotfix meets the ship criteria's size and paths: what a reroute ends the run with, or nothing. */
      const checkHotfix = async (headSha: string) => {
        const shipped = await run.stage(hotfixChanges, { pr: pullRequest, headSha });
        if (shipped.outcome !== 'failed') return undefined;
        const { missed } = shipped.output;
        await run.stage(reroute, {
          pr: pullRequest,
          from: LABEL,
          to: FULL,
          outside: missed,
          why: `This pull request is a hotfix that no longer meets the ship criteria: ${missed.join('; ')}.`,
        });
        return { rerouted: missed };
      };
      const hotfix = run.input.labels.some((label) => label.toLowerCase() === HOTFIX);
      const check = hotfix ? checkHotfix : checkProse;

      const rerouted = await check(run.input.headSha);
      if (rerouted !== undefined) return rerouted;
      return review(run, {
        label: LABEL,
        tracker: settings.tracker,
        gate: settings.gate,
        baseBranch: settings.base,
        ...(args.leakCheck === undefined ? {} : { leakCheck: args.leakCheck }),
        ...mergeOption(args, settings.label),
        // A hotfix changes code, so one reviewer looks for what it breaks.
        reviewers: [
          ...(hotfix ? [{ lens: 'bugs' as const, stage: reviewBugs }] : []),
          { lens: 'conventions', stage: reviewConventions },
          ...(args.reviewers ?? []),
        ],
        beforeMerge: check,
      });
    },
  );
}
