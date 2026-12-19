// triage: sail's own scheduled workflow. Every hour it first gives groom back each ticket it held for an open
// prerequisite whose prerequisites are all done (the regroom stage), then picks the oldest ticket or pull request left at `needs-human`
// that it has not triaged since its last run, has an agent diagnose it (one cause, quoted evidence, a next step), and
// comments the diagnosis. When the last run failed on something transient and code allows it, the item is also put
// back for one more run. A tick with nothing waiting completes without an agent. Composition only: every contract lives
// on its stage.
import { workflow } from 'sail';
import { scheduled } from 'sail/intakes';
import { type BuilderArguments, builderRun, builderSettings, workflowConventions } from '../../lib/builder';
import { regroom } from './stages/00-regroom/stage';
import { pick } from './stages/01-pick/stage';
import { diagnose } from './stages/02-diagnose/stage';
import { act } from './stages/03-act/stage';

/** triage's arguments: the base every builder takes. */
export type TriageArguments = BuilderArguments;

/** The triage workflow for a repository's arguments: the base's conventions file and extra stages. */
export function triage(args: TriageArguments = {}) {
  const settings = builderSettings(args);
  return workflow(
    'triage',
    {
      intake: scheduled,
      version: 4,
      schedule: { every: '1h' },
      maxConcurrentRuns: 1,
      description:
        'put groom back on held tickets whose prerequisites are done, then diagnose the oldest ticket or pull request left at needs-human, comment it, requeue a transient failure',
      ...workflowConventions(settings),
    },
    async (given) => {
      const run = builderRun(given, settings);
      // A failed list never stops the diagnosis below.
      const regrouped = await run.stage(regroom, {}, { onError: 'return' });
      const regroomed = regrouped.outcome === 'error' ? [] : regrouped.output.regroomed;

      const picked = await run.stage(pick);
      const { item } = picked.output;
      if (item === null) return { triaged: null, regroomed };

      const trail = picked.files['trail.md'];
      const diagnosed = await run.stage(diagnose, { trail, item });
      if (diagnosed.outcome === 'blocked') return run.fail(`diagnose blocked: ${diagnosed.reason}`);

      const acted = await run.stage(act, { item, diagnosis: diagnosed.output, trail });
      if (acted.outcome === 'failed') return run.fail(`act: ${acted.output.why}`);
      return { triaged: item.ref, cause: diagnosed.output.cause, requeued: acted.output.requeued, regroomed };
    },
  );
}
