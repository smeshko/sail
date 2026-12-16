// dependency-watch: sail's own scheduled workflow. Once a day it audits `bun.lock` against the security advisories and
// files one groomable ticket per fix. A tick that finds nothing new, or can't read the advisory feed, ends completed
// after its audit; `select` leaves out the fixes whose unreachable verdict is remembered and hands the agent at most
// `maxJudged` of the rest, worst first, and a run with nothing to judge ends completed after it. The agent judges which
// advisories sail reaches, and at most two tickets a run are filed. Composition only: every contract lives on its stage.
import { workflow } from 'sail';
import { scheduled } from 'sail/intakes';
import { Settings } from './schemas';
import { audit } from './stages/01-audit/stage';
import { select } from './stages/02-select/stage';
import { reach } from './stages/03-reach/stage';
import { remember } from './stages/04-remember/stage';
import { fileFixes } from './stages/05-file-fixes/stage';

export default workflow(
  'dependency-watch',
  {
    intake: scheduled,
    version: 2,
    settings: Settings,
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

    const selected = await run.stage(select, { fixes: { fixes }, limits: run.settings });
    if (selected.outcome === 'failed') return run.fail('select failed');
    const { remembered, deferred } = selected.output;
    const chosen = selected.output.fixes;
    if (chosen.length === 0)
      return { dueAt, reached, advisories, ticketed, fixes: [], filed: [], remembered, deferred };

    const judged = await run.stage(reach, { fixes: { fixes: chosen } });
    if (judged.outcome !== 'done') return run.fail(`reach: ${judged.outcome === 'blocked' ? judged.reason : 'error'}`);

    const remembering = await run.stage(remember, {
      audited: { fixes },
      fixes: { fixes: chosen },
      reach: judged.output,
    });
    if (remembering.outcome === 'failed') return run.fail('remember failed');

    const filed = await run.stage(fileFixes, { fixes: { fixes: chosen }, reach: judged.output });
    if (filed.outcome === 'failed') return run.fail('file-fixes failed');
    const { waiting, unreachable, unjudged, failed } = filed.output;
    // Every ticket it tried was refused: a cause that lasts would otherwise fail silently every day.
    const [first] = failed;
    if (first !== undefined && filed.output.filed.length === 0)
      return run.fail(`no ticket was filed: ${first.package}: ${first.error.split('\n')[0]}`);
    return {
      dueAt,
      reached,
      advisories,
      ticketed,
      fixes: chosen.map((fix) => fix.package),
      filed: filed.output.filed,
      remembered,
      deferred,
      waiting,
      unreachable,
      unjudged,
      failed,
    };
  },
);
