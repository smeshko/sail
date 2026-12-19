// review: a factory-labelled pull request in, merged out. The commit log is written before the reviewers start, which read it
// and the patch as files. Validation, the leak check (including its Jev pass), the
// demonstration and five reviewers look at it at once (no demonstrate agent starts when the body's
// Demonstration section says `Surface: none`: the judge and the ticket read why nothing was shown); Jev triages clear findings, then a judge
// decides what each finding becomes (fixed here, filed as a ticket, or dropped)
// and which reviews are too thin to trust. Up to three fix passes follow, each checked by the agent, with Jev's answers as its hint, beside fresh
// validation; a pass that commits nothing and leaves the same findings open ends them early. A pass starts only for a
// finding, and every finding is at medium or above: a reviewer's low finding is dropped, and its nits are listed in the report. Then
// the fixes are pushed, the tickets filed, the demonstration attached to the ticket, the review commented, and the pull
// request merged once its checks pass. Landing has up to three merges of its own, whatever the fix rounds used: each
// retry merges the base in, an agent resolving any conflict, and sends checks still red after a rerun to fix as
// findings; each is validated and pushed before the next merge, and the last merge fails instead of retrying. A review
// that leaves findings open, one too thin to trust, or a pull request that
// can't land in its three merges, comments why, takes the label off and fails, leaving the pull request to a human; so
// does one a stage blocked, which also puts needs-human on, since no run of it would get further.
// A pull request that changes a gate file is handed to a human before any merge, unless its only gate file is this
// workflow's settings.json and its set replay ran clean, with no score dropped, on the head about to merge.
// With `merge: false` nothing lands: a review with nothing open swaps the label for `reviewed` (stages/reviewed) and
// completes, and a person merges.
// The leak check's findings are grouped: one per tracker-key prefix, denylist term or Jev line, with its count.
// Composition only: the body is review() in lib/review/review.ts, shared with review-light; every contract lives on its stage, and every check that needs no judgment is a script.
// reviewWorkflow() builds it from a repository's arguments (lib/builder.ts, and the leak check and extra reviewers
// below); with none it is sail's review less the leak check, which sail passes as its own. A repository whose gate,
// conventions file or tracker is not sail's gets no demonstration: the demonstrate agent drives sail's demo harness.
// A pull request that changes a review prompt or review settings file also has the replay set scored under the base and the changed definition, shown in the report.
import { workflow } from 'sail';
import { pr } from 'sail/intakes';
import { builderRun, builderSettings, workflowConventions } from '../../lib/builder';
import { mergeOption, type ReviewArguments, review } from '../../lib/review/review';
import { Settings } from '../../lib/review/schemas';
import { reviewBugs } from '../../stages/review-bugs/stage';
import { reviewConventions } from '../../stages/review-conventions/stage';
import { noSurface } from './demonstration';
import { demonstrate } from './stages/04-demonstrate/stage';
import { reviewRequirements } from './stages/05-review-requirements/stage';
import { reviewArchitecture } from './stages/06-review-architecture/stage';
import { reviewTests } from './stages/08-review-tests/stage';
import { attachDemonstration } from './stages/16-attach-demonstration/stage';

/**
 * The review workflow for a repository's arguments: its designation label is the `factory` label, which the factory's
 * pull requests carry, and a review that can't finish takes it off.
 */
export function reviewWorkflow(args: ReviewArguments = {}) {
  const settings = builderSettings(args);
  const LABEL = settings.labels.factory;
  return workflow(
    'review',
    {
      intake: pr,
      version: 25,
      settings: Settings,
      // The watch polls project.yaml's `label` unless the factory's own label is another.
      watch: { every: '5m', ...(LABEL === 'factory' ? {} : { label: LABEL }) },
      // Two pull requests at a time, though each merge moves the base the other is being reviewed against.
      maxConcurrentRuns: 2,
      description: 'validate, leak-check, demonstrate and review five ways at once, judge, fix in rounds, merge',
      ...workflowConventions(settings),
    },
    (given) => {
      const run = builderRun(given, settings);
      return review(run, {
        label: LABEL,
        tracker: settings.tracker,
        gate: settings.gate,
        baseBranch: settings.base,
        ...(args.leakCheck === undefined ? {} : { leakCheck: args.leakCheck }),
        ...mergeOption(args, settings.label),
        // The reviewers, in the order the group calls their stages.
        reviewers: [
          { lens: 'requirements', stage: reviewRequirements },
          { lens: 'architecture', stage: reviewArchitecture },
          { lens: 'bugs', stage: reviewBugs },
          { lens: 'tests', stage: reviewTests },
          { lens: 'conventions', stage: reviewConventions },
          ...(args.reviewers ?? []),
        ],
        // The demonstrate agent drives sail's own demo harness, so a repository that is not sail has none. No
        // demonstrate agent starts either when the body's Demonstration section says `Surface: none`: decided here, once.
        ...(settings.sail ? { demonstrate } : {}),
        skipped: noSurface(run.input.body),
        attachDemonstration: (demonstration, ticketKey, pullRequest) =>
          run.stage(attachDemonstration, { demonstration, ticketKey, pr: pullRequest }),
      });
    },
  );
}
