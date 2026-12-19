// hotfix: a ticket labelled `hotfix`, which groom's ticket route sent here, becomes a pull request with no plan: `scout`
// names the likely cause, a `build` loop writes a failing test and the smallest fix and validates it, then the ship
// criteria are checked: code checks the size and the paths (`ship-criteria`), a scratch worktree shows a test fails
// without the fix (`proving-test`), and the scout's causes are counted. A fix that meets them all opens a pull request
// carrying `review-light` and `hotfix`, which the light review takes. One that misses any, validation included, still
// opens its pull request, as a draft with no label that nothing reviews or merges, and hands the ticket to a person with
// each missed criterion named: the run completes, since a draft is this route's designed end. A scout or a build that
// ends blocked, or a build that commits nothing, hands the ticket over and fails the run, as the chore does.
// Composition only: every contract lives on its stage.
import { type ProducedFile, workflow } from 'sail';
import { ticket } from 'sail/intakes';
import { type BuilderArguments, builderRun, builderSettings, workflowConventions } from '../../lib/builder';
import { handOverTicket } from '../../stages/hand-over-ticket/stage';
import { open } from '../../stages/open/stage';
import { redTests, Validation, validate } from '../../stages/validate/stage';
import { scout } from './stages/01-scout/stage';
import { build } from './stages/02-build/stage';
import { shipCriteria } from './stages/03-ship-criteria/stage';
import { provingTest } from './stages/04-proving-test/stage';

const PASSES = 2;

/** hotfix's arguments: the base every builder takes. */
export type HotfixArguments = BuilderArguments;

/** The hotfix workflow for a repository's arguments: its designation label is the `hotfix` label, which its pull
 * request carries beside the `review-light` label. */
export function hotfix(args: HotfixArguments = {}) {
  const settings = builderSettings(args);
  const LABEL = settings.labels.hotfix;
  return workflow(
    'hotfix',
    {
      intake: ticket,
      version: 6,
      watch: { every: '5m', label: LABEL },
      maxConcurrentRuns: 1,
      description:
        'scout and build a small bug ticket with no plan, check the ship criteria, then a pull request for the light review or a draft handed to a person',
      ...workflowConventions(settings),
    },
    async (given) => {
      const run = builderRun(given, settings);
      const { ticketKey } = run.input;
      const handOff = async (reason: string) => {
        await run.stage(handOverTicket, { ticketKey, label: LABEL, reason, workflow: 'hotfix', unstart: true });
        return run.handOver(reason, {
          nextStep: `clear the cause and put \`${LABEL}\` back to run it again`,
        });
      };

      const scouted = await run.stage(scout, { brief: run.intake.files['brief.md'] });
      if (scouted.outcome === 'blocked') return handOff(`scout blocked: ${scouted.reason}`);
      const { causes } = scouted.output;

      let described: { title: string; body: ProducedFile } | null = null;
      let valid = false;
      let passes = 0;
      for (const iteration of run.loop('build', { max: PASSES, feedback: Validation })) {
        passes++;
        const built = await run.stage(build, {
          brief: run.intake.files['brief.md'],
          ticketKey,
          causes,
          feedback: iteration.previous,
        });
        if (built.outcome === 'blocked') return handOff(`build blocked: ${built.reason}`);
        described = { title: built.output.title, body: built.files['pr-body.md'] };

        const v = await run.stage(validate);
        if (v.outcome === 'failed' && v.output.baseRed)
          return run.fail(`${settings.base} is red: ${redTests(v.output)}`);
        if (v.outcome === 'failed') {
          if (passes === PASSES) break;
          iteration.fail(v.output);
          continue;
        }
        valid = true;
        break;
      }
      if (described === null) return run.fail('build: no pass ran');

      // Every criterion is checked, so the ticket names all the ones it missed.
      const ship = await run.stage(shipCriteria);
      if (ship.output.paths.length === 0) return handOff('the build committed nothing');
      const proving = await run.stage(provingTest);

      const missed: string[] = [];
      if (causes.length !== 1) missed.push(`one likely cause with evidence: the scout named ${causes.length}`);
      missed.push(...ship.output.missed);
      if (proving.outcome === 'failed') {
        missed.push(`a test in the change fails without the fix: ${proving.output.reason}`);
      }
      if (!valid) missed.push(`validate passes: it still fails after ${PASSES} passes`);

      if (missed.length === 0) {
        const pr = await run.stage(open, {
          title: described.title,
          body: described.body,
          ticketKey,
          labels: [settings.labels['review-light'], LABEL],
        });
        return { pr: pr.output };
      }

      const pr = await run.stage(open, {
        title: described.title,
        body: described.body,
        ticketKey,
        labels: [],
        draft: true,
      });
      await run.stage(handOverTicket, {
        ticketKey,
        label: LABEL,
        reason: `handed over as a draft pull request, ${pr.output.url}, which nothing merges. It missed the ship criteria: ${missed.join('; ')}`,
        workflow: 'hotfix',
        // The pull request is open and `open` moved the ticket to in review.
        unstart: false,
      });
      return { pr: pr.output, draft: true, missed };
    },
  );
}
