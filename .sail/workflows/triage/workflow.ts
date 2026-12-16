// triage: sail's own scheduled workflow. Every hour it picks the oldest ticket or pull request left at `needs-human`
// that it has not triaged since its last run, has an agent diagnose it (one cause, quoted evidence, a next step), and
// comments the diagnosis. When the last run failed on something transient and code allows it, the item is also put
// back for one more run. A tick with nothing waiting completes without an agent. Composition only: every contract lives
// on its stage.
import { workflow } from 'sail';
import { scheduled } from 'sail/intakes';
import { pick } from './stages/01-pick/stage';
import { diagnose } from './stages/02-diagnose/stage';
import { act } from './stages/03-act/stage';

export default workflow(
  'triage',
  {
    intake: scheduled,
    version: 1,
    schedule: { every: '1h' },
    maxConcurrentRuns: 1,
    description:
      'diagnose the oldest ticket or pull request left at needs-human, comment it, requeue a transient failure',
  },
  async (run) => {
    const picked = await run.stage(pick);
    const { item } = picked.output;
    if (item === null) return { triaged: null };

    const trail = picked.files['trail.md'];
    const diagnosed = await run.stage(diagnose, { trail, item });
    if (diagnosed.outcome === 'blocked') return run.fail(`diagnose blocked: ${diagnosed.reason}`);

    const acted = await run.stage(act, { item, diagnosis: diagnosed.output, trail });
    if (acted.outcome === 'failed') return run.fail('act: the comment could not be posted');
    return { triaged: item.ref, cause: diagnosed.output.cause, requeued: acted.output.requeued };
  },
);
