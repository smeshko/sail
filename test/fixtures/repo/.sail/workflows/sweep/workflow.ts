// sweep: a scheduled workflow, started by a tick with no ticket or pull request. It looks, looks again to confirm, and
// returns what it saw.
import { workflow } from 'sail';
import { scheduled } from 'sail/intakes';
import { look } from './stages/look/stage';

export default workflow(
  'sweep',
  { intake: scheduled, version: 1, schedule: { every: '30s' }, maxConcurrentRuns: 1 },
  async (run) => {
    const first = await run.stage(look);
    if (first.outcome === 'failed') return run.fail('look failed');
    const seen = await run.stage(look);
    if (seen.outcome === 'failed') return run.fail('look failed');
    return { dueAt: run.input.dueAt, found: seen.output.found };
  },
);
