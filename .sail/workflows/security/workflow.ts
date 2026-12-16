// security: a scheduled workflow that checks a rotating part of the code against the cookbook's vulnerability classes.
// So far it picks this run's areas; the checks follow.
import { workflow } from 'sail';
import { scheduled } from 'sail/intakes';
import { pickAreas } from './stages/01-pick-areas/stage';

export default workflow(
  'security',
  {
    intake: scheduled,
    version: 1,
    schedule: { every: '24h' },
    maxConcurrentRuns: 1,
    description: 'check a rotating part of the code against a cookbook of vulnerability classes, daily',
  },
  async (run) => {
    const picked = await run.stage(pickAreas);
    if (picked.outcome !== 'passed') return run.fail(`pick-areas: ${picked.outcome}`);
    return { areas: picked.output.areas };
  },
);
