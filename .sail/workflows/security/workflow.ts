// security: a scheduled workflow that checks a rotating part of the code against the cookbook's vulnerability classes.
// Route: pick-areas (fails the run on a broken cookbook) → check-class, once per class in one group → confirm-finding,
// once per candidate in one group, at most MAX_CONFIRMS → the shared file-follow-ups (with something confirmed), each
// finding a bug with no pull request → record-coverage, only when every class was checked and every candidate taken
// answered. A check or a confirmation that ends in error is handed back, not the run's failure: the run fails only when
// pick-areas does, no class could be checked or every ticket was refused. The result lists what was confirmed, what was
// dropped with the confirmer's reason, what was left unconfirmed by an error, and what was deferred.
import { workflow, type z } from 'sail';
import { scheduled } from 'sail/intakes';
import { type FollowUp, fileFollowUps } from 'sail-workflows/stages/file-follow-ups/stage';
import type { Finding } from './schemas';
import { pickAreas } from './stages/01-pick-areas/stage';
import { checkClass } from './stages/02-check-class/stage';
import { confirmFinding } from './stages/03-confirm-finding/stage';
import { recordCoverage } from './stages/04-record-coverage/stage';

/** The most candidates one run confirms: the rest are deferred, highest severity first. */
const MAX_CONFIRMS = 4;
const SEVERITY = { high: 0, medium: 1, low: 2 } as const;

/** A confirmed finding as the follow-up it is filed as: a bug, its description ending with the fix and where it is. */
function toFollowUp(finding: z.infer<typeof Finding>): z.infer<typeof FollowUp> {
  return {
    title: finding.title,
    description: [
      finding.description,
      `Fix: ${finding.fix}`,
      `\`${finding.file}:${finding.line}\``,
      `Class: ${finding.classId}. Confirmed: ${finding.reason}`,
    ].join('\n\n'),
    type: 'bug',
    trigger: finding.trigger,
    fromReview: false,
  };
}

export default workflow(
  'security',
  {
    intake: scheduled,
    version: 2,
    // Weekly: a run may spend up to $20, six class checks and four confirmations at $2 each.
    schedule: { every: '168h' },
    maxConcurrentRuns: 1,
    description: 'check a rotating part of the code against a cookbook of vulnerability classes, weekly',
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
    const confirmed: z.infer<typeof Finding>[] = [];
    const dropped: { title: string; reason: string }[] = [];
    // A confirmation that ended in error or blocked refuted nothing: its candidate is unconfirmed, not dropped.
    const unconfirmed: { title: string; reason: string }[] = [];
    taken.forEach((each, index) => {
      const answer = confirmations[index];
      if (answer?.outcome === 'done' && answer.output.confirmed)
        confirmed.push({ classId: each.klass.id, ...each.candidate, reason: answer.output.reason });
      else if (answer?.outcome === 'done') dropped.push({ title: each.candidate.title, reason: answer.output.reason });
      else
        unconfirmed.push({
          title: each.candidate.title,
          reason: answer?.outcome === undefined ? 'no answer' : `${answer.outcome}: ${answer.reason}`,
        });
    });

    // Confirmed is in severity order already, and the shared stage keeps the order of its bugs.
    const filing =
      confirmed.length === 0
        ? null
        : await run.stage(fileFollowUps, {
            followUps: { followUps: confirmed.map(toFollowUp) },
            origin: 'the security check',
          });
    if (filing !== null && filing.outcome !== 'passed') return run.fail(`file-follow-ups: ${filing.outcome}`);
    // A ticket source that refuses every ticket fails the run before the areas are recorded: a cause that lasts would
    // otherwise drop each day's confirmed findings silently, and the same areas are checked again.
    const [refused] = filing?.output.failed ?? [];
    if (filing !== null && filing.output.filed.length === 0 && refused !== undefined)
      return run.fail(`no ticket was filed: ${refused.error.split('\n')[0]}`);

    // A class left unchecked or a candidate left unconfirmed, as by a provider that could not be reached, leaves the
    // areas unrecorded: the next run picks them again, rather than the rotation moving on past what wasn't looked at.
    const complete = unchecked.length === 0 && unconfirmed.length === 0;
    if (complete) {
      const recorded = await run.stage(recordCoverage, { areas, known });
      if (recorded.outcome !== 'passed') return run.fail(`record-coverage: ${recorded.outcome}`);
    }

    return {
      dueAt: run.input.dueAt,
      areas,
      classes: classes.length,
      unchecked,
      confirmed,
      dropped,
      unconfirmed,
      deferred,
      recorded: complete,
      filed: filing?.output.filed ?? [],
      skipped: filing?.output.skipped ?? [],
      noted: filing?.output.noted ?? [],
      failed: filing?.output.failed ?? [],
    };
  },
);
