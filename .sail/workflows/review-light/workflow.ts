// review-light: a pull request labelled `review-light` in, merged out, for one that changes prose alone, such as a chore's.
// A script, `prose-changes`, checks first that every file it changes is prose (.sail/lib/prose.mjs); one that changes any
// other is sent on to the full review (`reroute`: `review-light` off, `factory` on) and this run ends completed, since
// nothing failed. Otherwise the shared review runs with one reviewer, the conventions reviewer, and no demonstration:
// validation, the leak check, that reviewer and the judge, fix rounds, push, the report and the landing loop are the full
// review's own (.sail/lib/review/review.ts). Fix rounds run on the builder profile and may commit code, so the check
// runs again on the head about to merge, before the gate-files check.
// A pull request that changes a gate file is handed to a human before any merge, as the full review does.
import { workflow } from 'sail';
import { pr } from 'sail/intakes';
import { review } from '../../lib/review/review';
import { Settings } from '../../lib/review/schemas';
import { reviewConventions } from '../../stages/review-conventions/stage';
import { proseChanges } from './stages/01-prose-changes/stage';
import { reroute } from './stages/02-reroute/stage';

/** The designation label of this review. */
const LABEL = 'review-light';

/** The label of the full review, which takes a pull request that is not prose. */
const FULL = 'factory';

export default workflow(
  'review-light',
  {
    intake: pr,
    version: 2,
    settings: Settings,
    watch: { every: '5m', label: LABEL },
    maxConcurrentRuns: 2,
    description:
      'check a pull request changes prose alone, then validate, leak-check, review conventions, judge, fix, merge',
  },
  async (run) => {
    const pullRequest = { number: run.input.number, url: run.input.url };
    /** Checks the head is prose alone: what a reroute ends the run with, or nothing. */
    const checkProse = async (headSha: string) => {
      const prose = await run.stage(proseChanges, { pr: pullRequest, headSha });
      if (prose.outcome !== 'failed') return undefined;
      const { outside } = prose.output;
      await run.stage(reroute, { pr: pullRequest, from: LABEL, to: FULL, outside });
      return { rerouted: outside };
    };

    const rerouted = await checkProse(run.input.headSha);
    if (rerouted !== undefined) return rerouted;
    return review(run, {
      label: LABEL,
      reviewers: [{ lens: 'conventions', stage: reviewConventions }],
      beforeMerge: checkProse,
    });
  },
);
