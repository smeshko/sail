// chore: a ticket labelled `chore`, which groom's ticket route sent here, becomes a pull request with no plan: the agent
// writes the prose change from the ticket's brief, a script checks the branch changed prose only, validation runs
// `bun run gate`, and the shared `open` stage pushes the branch and opens the pull request into the base branch. The pull
// request carries the `review-light` label, so the light review takes it (it sends one that changes more than prose to the full review), and its body says
// `Surface: none`, so the review has nothing to demonstrate. A pass whose validation fails goes back to `write` once;
// a branch that changed anything but prose, or an agent that ends blocked, hands the ticket to a person: groom judged
// it wrong, and no second pass fixes that. Composition only: every contract lives on its stage.
import { type ProducedFile, workflow } from 'sail';
import { ticket } from 'sail/intakes';
import { type BuilderArguments, builderRun, builderSettings, workflowConventions } from '../../lib/builder';
import { handOverTicket } from '../../stages/hand-over-ticket/stage';
import { open } from '../../stages/open/stage';
import { redTests, Validation, validate } from '../../stages/validate/stage';
import { write } from './stages/01-write/stage';
import { proseOnly } from './stages/02-prose-only/stage';

const PASSES = 2;

/** chore's arguments: the base every builder takes. */
export type ChoreArguments = BuilderArguments;

/** The chore workflow for a repository's arguments: its designation label is the `chore` label, and its pull request
 * carries the `review-light` label. */
export function chore(args: ChoreArguments = {}) {
  const settings = builderSettings(args);
  const LABEL = settings.labels.chore;
  return workflow(
    'chore',
    {
      intake: ticket,
      version: 6,
      watch: { every: '5m', label: LABEL },
      maxConcurrentRuns: 1,
      description: 'write a prose-only ticket with no plan, check it changed prose only, validate, pull request',
      ...workflowConventions(settings),
    },
    async (given) => {
      const run = builderRun(given, settings);
      const { ticketKey } = run.input;
      const handOff = async (reason: string) => {
        await run.stage(handOverTicket, { ticketKey, label: LABEL, reason, workflow: 'chore', unstart: true });
        return run.handOver(reason, {
          nextStep: `clear the cause and put \`${LABEL}\` back to run it again`,
        });
      };

      let described: { title: string; body: ProducedFile } | null = null;
      let valid = false;
      let passes = 0;
      for (const iteration of run.loop('write', { max: PASSES, feedback: Validation })) {
        passes++;
        const written = await run.stage(write, {
          brief: run.intake.files['brief.md'],
          ticketKey,
          feedback: iteration.previous,
        });
        if (written.outcome === 'blocked') return handOff(`write blocked: ${written.reason}`);
        described = { title: written.output.title, body: written.files['pr-body.md'] };

        const prose = await run.stage(proseOnly);
        if (prose.outcome === 'failed') {
          const { outside } = prose.output;
          const changed = outside.length > 0 ? outside.join(', ') : 'nothing';
          return handOff(`not a chore: the branch changed ${changed}: groom it again for the factory`);
        }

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
      if (!valid || described === null) return run.fail(`write: validation still fails after ${PASSES} passes`);

      const pr = await run.stage(open, {
        title: described.title,
        body: described.body,
        ticketKey,
        labels: [settings.labels['review-light']],
      });
      return { pr: pr.output };
    },
  );
}
