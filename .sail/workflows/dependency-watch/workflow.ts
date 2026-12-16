// dependency-watch: sail's own scheduled workflow. Once a day it audits `bun.lock` against the security advisories and
// files one groomable ticket per fix. A tick that finds nothing new, or can't read the advisory feed, ends completed
// after its audit. Composition only: every contract lives on its stage.
import { workflow } from 'sail';
import { scheduled } from 'sail/intakes';
import { audit } from './stages/01-audit/stage';

export default workflow(
  'dependency-watch',
  {
    intake: scheduled,
    version: 1,
    schedule: { every: '24h' },
    maxConcurrentRuns: 1,
    description: 'audit bun.lock against the security advisories and file a ticket per vulnerable package',
  },
  async (run) => {
    const { dueAt } = run.input;
    const audited = await run.stage(audit);
    if (audited.outcome === 'failed') return run.fail('audit failed');
    const { reached, advisories, ticketed, fixes } = audited.output;
    if (!reached || fixes.length === 0) return { dueAt, reached, advisories, ticketed, fixes: [], filed: [] };
    return { dueAt, reached, advisories, ticketed, fixes: fixes.map((fix) => fix.package), filed: [] };
  },
);
