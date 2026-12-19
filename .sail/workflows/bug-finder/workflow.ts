// bug-finder: a scheduled workflow that reads one directory's code and files at most one evidenced bug ticket. Route:
// open-tickets (stop at MAX_OPEN of its own open) → focus (stop when it has no file) → find-bugs (stop with no
// candidate) → check-evidence (stop when none is kept) → select-bug (stop when none is chosen) → file-follow-ups with
// the one chosen. Every stop ends the run completed with a reason; only a stage that ends blocked or in error, or a
// ticket that can't be filed, fails it. Composition only: every contract lives on its stage.
import { workflow } from 'sail';
import { scheduled } from 'sail/intakes';
import { fileFollowUps } from 'sail-workflows/stages/file-follow-ups/stage';
import { chosen, toFollowUp } from './route';
import { openTickets } from './stages/01-open-tickets/stage';
import { focus } from './stages/02-focus/stage';
import { findBugs } from './stages/03-find-bugs/stage';
import { checkEvidence } from './stages/04-check-evidence/stage';
import { selectBug } from './stages/05-select-bug/stage';

/** Open tickets of its own at which a run looks no further: the backlog holds enough to read. */
const MAX_OPEN = 5;
const LABEL = 'bug-finder';

export default workflow(
  'bug-finder',
  {
    intake: scheduled,
    version: 2,
    schedule: { every: '24h' },
    maxConcurrentRuns: 1,
    description: 'read a random part of the code daily and file at most one bug ticket with evidence',
  },
  async (run) => {
    const stop = (reason: string) => ({ filed: null, reason });

    const open = await run.stage(openTickets);
    if (open.outcome !== 'passed') return run.fail(`open-tickets: ${open.outcome}`);
    if (open.output.own >= MAX_OPEN) return stop(`${open.output.own} open tickets of its own: not looking`);

    const focused = await run.stage(focus);
    if (focused.outcome !== 'passed') return run.fail(`focus: ${focused.outcome}`);
    if (focused.output.files.length === 0) return stop('no source files to read');

    const found = await run.stage(findBugs, { focus: focused.output, openTickets: open.files['open-tickets.md'] });
    if (found.outcome === 'blocked') return run.fail(`find-bugs blocked: ${found.reason}`);
    if (found.output.candidates.length === 0) return stop('no candidates');

    const checked = await run.stage(checkEvidence, { candidates: found.output });
    if (checked.outcome !== 'passed') return run.fail(`check-evidence: ${checked.outcome}`);
    if (checked.output.kept.length === 0) return stop('no candidate kept: its evidence did not exist');

    const selected = await run.stage(selectBug, {
      candidates: checked.output.kept,
      openTickets: open.files['open-tickets.md'],
    });
    if (selected.outcome === 'blocked') return run.fail(`select-bug blocked: ${selected.reason}`);
    const candidate = chosen(checked.output.kept, selected.output);
    if (candidate === null) return stop('no candidate passed the rubric');

    const filed = await run.stage(fileFollowUps, {
      followUps: { followUps: [toFollowUp(candidate)] },
      origin: 'the bug finder',
      labels: [LABEL],
    });
    if (filed.outcome !== 'passed') return run.fail(`file-follow-ups: ${filed.outcome}`);
    const [failed] = filed.output.failed;
    if (failed !== undefined) return run.fail(`the ticket was not filed: ${failed.error.split('\n')[0]}`);
    return {
      filed: filed.output.filed[0] ?? null,
      reason: filed.output.skipped.length > 0 ? 'a duplicate of an open ticket' : 'filed',
    };
  },
);
