// security: a scheduled workflow that checks a rotating part of the code against the cookbook's vulnerability classes.
// Route: pick-areas (fails the run on a broken cookbook) → check-class, once per class in one group → confirm-finding,
// once per candidate in one group, at most MAX_CONFIRMS → record-coverage. A check or a confirmation that ends in error
// is handed back, not the run's failure: the run fails only when pick-areas does or no class could be checked. The
// result lists what was confirmed, what was dropped with the confirmer's reason, and what was deferred.
import { workflow } from 'sail';
import { scheduled } from 'sail/intakes';
import { pickAreas } from './stages/01-pick-areas/stage';
import { checkClass } from './stages/02-check-class/stage';
import { confirmFinding } from './stages/03-confirm-finding/stage';
import { recordCoverage } from './stages/05-record-coverage/stage';

/** The most candidates one run confirms: the rest are deferred, highest severity first. */
const MAX_CONFIRMS = 4;
const SEVERITY = { high: 0, medium: 1, low: 2 } as const;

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
    const { areas, known, classes } = picked.output;

    const checks = await run.all(
      classes.map((klass) => [checkClass, { klass, areas }, { onError: 'return' }] as const),
    );
    const unchecked: string[] = [];
    const found = checks.flatMap((check, index) => {
      const klass = classes[index];
      if (klass === undefined) return [];
      if (check.outcome !== 'done') {
        unchecked.push(klass.id);
        return [];
      }
      return check.output.candidates.map((candidate) => ({ klass, order: index, candidate }));
    });
    if (unchecked.length === classes.length) return run.fail('no class could be checked');

    const ordered = found
      .map((each, position) => ({ each, position }))
      .sort(
        (a, b) =>
          SEVERITY[a.each.candidate.severity] - SEVERITY[b.each.candidate.severity] ||
          a.each.order - b.each.order ||
          a.position - b.position,
      )
      .map(({ each }) => each);
    const taken = ordered.slice(0, MAX_CONFIRMS);
    const deferred = ordered.slice(MAX_CONFIRMS).map((each) => ({ title: each.candidate.title }));

    const confirmations =
      taken.length === 0
        ? []
        : await run.all(
            taken.map(
              (each) =>
                [confirmFinding, { candidate: each.candidate, klass: each.klass }, { onError: 'return' }] as const,
            ),
          );
    const confirmed: { classId: string; reason: string; [key: string]: unknown }[] = [];
    const dropped: { title: string; reason: string }[] = [];
    taken.forEach((each, index) => {
      const answer = confirmations[index];
      if (answer?.outcome === 'done' && answer.output.confirmed)
        confirmed.push({ classId: each.klass.id, ...each.candidate, reason: answer.output.reason });
      else if (answer?.outcome === 'done') dropped.push({ title: each.candidate.title, reason: answer.output.reason });
      else
        dropped.push({
          title: each.candidate.title,
          reason: `not confirmed: ${answer?.outcome === 'error' ? answer.reason : (answer?.outcome ?? 'no answer')}`,
        });
    });

    const recorded = await run.stage(recordCoverage, { areas, known });
    if (recorded.outcome !== 'passed') return run.fail(`record-coverage: ${recorded.outcome}`);

    return {
      dueAt: run.input.dueAt,
      areas,
      classes: classes.length,
      unchecked,
      confirmed,
      dropped,
      deferred,
    };
  },
);
