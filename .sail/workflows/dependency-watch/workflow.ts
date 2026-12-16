// dependency-watch: sail's own scheduled workflow. Once a day it audits `bun.lock` against the security advisories and
// files one groomable ticket per group of direct dependencies to update. A tick that finds nothing new, or can't
// read the advisory feed, ends completed after its audit. `trial` makes the trial update of each family of direct
// dependencies that brings a vulnerable transitive package in (and of the families together, for an advisory more than
// one brings in that none alone clears), and hands on only the advisories some update clears; a run with nothing left ends
// completed after it. `select` leaves out the fixes whose unreachable verdict is remembered and hands the agent at most
// `maxJudged` of the rest, worst first, and a run with nothing to judge ends completed after it. The agent judges which
// advisories sail reaches, and at most two tickets a run are filed. Composition only: every contract lives on its stage.
import { workflow } from 'sail';
import { scheduled } from 'sail/intakes';
import { Settings } from './schemas';
import { audit } from './stages/01-audit/stage';
import { trial } from './stages/02-trial/stage';
import { select } from './stages/03-select/stage';
import { reach } from './stages/04-reach/stage';
import { remember } from './stages/05-remember/stage';
import { fileFixes } from './stages/06-file-fixes/stage';

export default workflow(
  'dependency-watch',
  {
    intake: scheduled,
    version: 4,
    settings: Settings,
    schedule: { every: '24h' },
    maxConcurrentRuns: 1,
    description: 'audit bun.lock against the security advisories and file a ticket per vulnerable package',
  },
  async (run) => {
    const { dueAt } = run.input;
    const audited = await run.stage(audit);
    if (audited.outcome === 'failed') return run.fail('audit failed');
    const { reached, advisories, ticketed, fixes, reported } = audited.output;
    if (!reached || fixes.length === 0) return { dueAt, reached, advisories, ticketed, fixes: [], filed: [] };

    const tried = await run.stage(trial, { audited: { fixes, reported }, limits: run.settings });
    if (tried.outcome === 'failed') return run.fail('trial failed');
    const { uncleared, untried } = tried.output;
    const cleared = tried.output.fixes;
    if (cleared.length === 0) return { dueAt, reached, advisories, ticketed, fixes: [], filed: [], uncleared, untried };

    const selected = await run.stage(select, { fixes: { fixes: cleared }, limits: run.settings });
    if (selected.outcome === 'failed') return run.fail('select failed');
    const { remembered, deferred } = selected.output;
    const chosen = selected.output.fixes;
    if (chosen.length === 0)
      return { dueAt, reached, advisories, ticketed, fixes: [], filed: [], remembered, deferred, uncleared, untried };

    const judged = await run.stage(reach, { fixes: { fixes: chosen } });
    if (judged.outcome !== 'done') return run.fail(`reach: ${judged.outcome === 'blocked' ? judged.reason : 'error'}`);

    const remembering = await run.stage(remember, {
      audited: { fixes },
      fixes: { fixes: chosen },
      reach: judged.output,
    });
    if (remembering.outcome === 'failed') return run.fail('remember failed');

    const filed = await run.stage(fileFixes, {
      fixes: { fixes: chosen },
      reach: judged.output,
      trial: tried.output,
    });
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
      uncleared,
      untried,
      waiting,
      unreachable,
      unjudged,
      failed,
    };
  },
);
