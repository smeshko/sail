// review(): the body of a review, shared by the workflows that review a pull request. A pull request goes in and is merged
// out, or handed to a person. The commit log is written before the reviewers start, which read it and the patch as files.
// Validation, the leak check (including its Jev pass), an optional demonstration and the reviewers the caller names look at
// it at once; Jev triages clear findings, then a judge decides what each finding becomes (fixed here, filed as a ticket,
// or dropped) and which reviews are too thin to trust. Up to three fix passes follow, each checked by the agent, with Jev's
// answers as its hint, beside fresh validation; a pass that commits nothing and leaves the same findings open ends them
// early. A pass starts only for a finding, and every finding is at medium or above: a reviewer's low finding is dropped,
// and its nits are listed in the report. Then the fixes are pushed, the tickets filed, the demonstration attached to the
// ticket when the caller has a stage for it, the review commented, and the pull request merged once its checks pass.
// Landing has up to three merges of its own, whatever the fix rounds used: each retry merges the base in, an agent
// resolving any conflict, and sends checks still red after a rerun to fix as findings; each is validated and pushed before
// the next merge, and the last merge fails instead of retrying. A review that leaves findings open, one too thin to trust,
// or a pull request that can't land in its three merges, comments why, takes the label off and ends the run with a hand-over, leaving the pull
// request to a human; so does one a stage blocked, which also puts needs-human on, since no run of it would get further.
// With `reviewed` set, nothing lands: a review with nothing open swaps the label for it and completes, and a person merges.
// A pull request that changes a gate file is handed to a human before any merge, and the caller's `beforeMerge` may end
// the run first. The leak check's findings are grouped: one per tracker-key prefix, denylist term or Jev line, with its count.
// A pull request that changes a review prompt or review settings file has the replay set scored under the base definition and the changed one, and the report shows both. A clean replay with no score dropped lets a change whose only gate files are review settings files merge; otherwise the replay changes no merge or hand-over.
// The criteria stage picks the criteria files the change's paths match; the judge answers each by id and a failed one is a finding `K<n>` sent to fix. Every contract lives on its stage, and every check that needs no judgment is a script.
import type { Result, Run, StageDefinition, z } from 'sail';
import type { pr } from 'sail/intakes';
import { checkFix } from '../../stages/check-fix/stage';
import { commits } from '../../stages/commits/stage';
import { criteria } from '../../stages/criteria/stage';
import type { FollowUp } from '../../stages/file-follow-ups/stage';
import { fileFollowUps } from '../../stages/file-follow-ups/stage';
import { fix } from '../../stages/fix/stage';
import { gateFiles } from '../../stages/gate-files/stage';
import { handOver } from '../../stages/hand-over/stage';
import { jevFix } from '../../stages/jev-fix/stage';
import { jevTriage } from '../../stages/jev-triage/stage';
import { judge } from '../../stages/judge/stage';
import { merge } from '../../stages/merge/stage';
import { proposeMemory } from '../../stages/propose-memory/stage';
import { push } from '../../stages/push/stage';
import { replayChanges } from '../../stages/replay-changes/stage';
import { report } from '../../stages/report/stage';
import { requirements } from '../../stages/requirements/stage';
import { resolveConflicts } from '../../stages/resolve-conflicts/stage';
import { reviewed } from '../../stages/reviewed/stage';
import { setReplay } from '../../stages/set-replay/stage';
import { syncBase } from '../../stages/sync-base/stage';
import { updateDescription } from '../../stages/update-description/stage';
import { redTests, validate } from '../../stages/validate/stage';
import type { BuilderArguments } from '../builder';
import { leakRule } from './leak-rule';
import type { reviewer } from './reviewer';
import type {
  Demonstrated,
  Judgement,
  Leaks,
  Lens,
  NumberedFinding,
  Replayed,
  Reviewed,
  ReviewRecord,
  Triaged,
} from './schemas';
import { FixFeedback, type Settings } from './schemas';

export { leakRule };

/** The judge's reason for a skipped demonstration: a fixed sentence, since the body's own words are untrusted input. */
export const NO_SURFACE =
  "Not started: the pull request body's Demonstration section says there is no surface. Its words are in the brief.";

const FIX_PASSES = 3;

/** The most nits the report lists for one reviewer. */
const NITS = 3;

/** The most merges landing tries: each but the last may hand back a retry, for a sync with the base and a fix. */
const LAND_PASSES = 3;

/** `word` for one, `words` otherwise. */
const plural = (count: number, word: string) => (count === 1 ? word : `${word}s`);

/** The run a review is called with: a pull request's, with the review's settings. */
export type ReviewRun = Run<(typeof pr)['output'], (typeof pr)['produces'], z.infer<typeof Settings>>;

/** What a review with no leak check reads as its result: nothing found, and no Jev pass. */
const NO_LEAKS: z.infer<typeof Leaks> = {
  hits: [],
  groups: [],
  denylist: null,
  jev: { asked: false, failed: false, note: '', threshold: 0, lines: 0 },
};

export interface ReviewOptions {
  /** The designation label: the pull request carries it, and a review that can't finish takes it off. */
  readonly label: string;
  /**
   * The repository's leak check, run beside validation: a script stage that consumes `diff` (the patch), `base` and
   * `thresholds: { leakYes }`, and outputs `Leaks`. Each group it finds is an `L<n>` finding. Without it nothing is
   * checked for leaks.
   */
  readonly leakCheck?: StageDefinition;
  /** The reviewers' lenses and stages, in the order the group calls them. */
  readonly reviewers: readonly {
    readonly lens: z.infer<typeof Lens>;
    readonly stage: ReturnType<typeof reviewer<string>>;
  }[];
  /** The demonstrate stage: called with the reviewers unless `skipped` says there is no surface. Without it nothing is shown. */
  readonly demonstrate?: StageDefinition;
  /** Why nothing is demonstrated, from the pull request's body: `null` when there is a surface. */
  readonly skipped?: string | null;
  /** Puts the demonstration on the ticket; called only for a pull request with a ticket key. */
  readonly attachDemonstration?: (
    demonstration: z.infer<typeof Demonstrated>,
    ticketKey: string,
    pullRequest: { readonly number: number; readonly url: string },
  ) => Promise<unknown>;
  /** Called with the head about to merge, before each gate-files check: a value it returns is the run's result. */
  readonly beforeMerge?: (headSha: string) => Promise<unknown>;
  /**
   * The label a reviewed pull request carries, for a repository whose pull requests a person merges: a review that ends
   * with nothing open and no review too thin swaps the designation label for it, comments, and completes, with no
   * landing. Without it the review merges.
   */
  readonly reviewed?: string;
  /**
   * The tracker's key prefix the leak findings name, `ADW` when left out; `null` for a repository that gives none, whose
   * findings state no tracker-key rule.
   */
  readonly tracker?: string | null;
  /** The gate command validate runs, which a validation finding's title names: `bun run gate` when left out. */
  readonly gate?: string;
  /** The base branch a validation red on the base names: `staging` when left out. */
  readonly baseBranch?: string;
}

/** The rule a leak finding ends with: committed text names only the repository's own tickets, or none for no tracker. */
/** What the review and review-light builders take beside the builder base: the repository's leak check and reviewers. */
export interface ReviewArguments extends BuilderArguments {
  /** The repository's leak check, run beside validation: see `ReviewOptions.leakCheck`. None by default. */
  readonly leakCheck?: StageDefinition;
  /**
   * Extra reviewers, each a lens and its stage, called after the workflow's own, the stage made with `reviewer()`. None
   * by default.
   */
  readonly reviewers?: ReviewOptions['reviewers'];
  /**
   * Whether the review merges the pull request. `false` leaves the merge to a person: a review with nothing open swaps
   * its designation label for the `reviewed` label (suffixed) and completes. `true` by default.
   */
  readonly merge?: boolean;
}

/** The review options `args.merge` adds: the reviewed label when a person merges, none when the review does. */
export function mergeOption(args: Pick<ReviewArguments, 'merge'>, label: (name: string) => string) {
  return args.merge === false ? { reviewed: label('reviewed') } : {};
}

export async function review(run: ReviewRun, options: ReviewOptions) {
  const brief = run.intake.files['brief.md'];
  const { baseSha: base, headSha: since, ticketKey, number } = run.input;
  const pullRequest = { number, url: run.input.url };
  const gateCommand = options.gate ?? 'bun run gate';
  const baseBranch = options.baseBranch ?? 'staging';
  /** What a person does once the review has stopped: the comment the hand-over stages post says the same. */
  const nextStep = `put \`${options.label}\` back to review it again`;
  /** A stage blocked on what no run of this review can change: the pull request goes to a human, and the run records a hand-over. */
  const handOff = async (reason: string) => {
    await run.stage(handOver, { pr: pullRequest, label: options.label, reason });
    return run.handOver(reason, { nextStep });
  };

  const req = await run.stage(requirements, { ticketKey: ticketKey ?? '' });
  const reading = { brief, requirements: req.files['requirements.md'], base };
  // The reviewers have no shell: the commit log is written for them here, and the patch is the intake's.
  const log = await run.stage(commits, { base });
  // The criteria files whose paths this change touches, and the criteria marked always: the judge answers each by id.
  // Picked before anything that costs: a malformed criteria file ends the run here, not after the reviewers have run.
  const picked = await run.stage(criteria, { base });
  const reviewing = {
    brief,
    requirements: req.files['requirements.md'],
    diff: run.intake.files['diff.patch'],
    commits: log.files['commits.txt'],
  };

  // Everything that looks at the pull request, at once. The reviewers come last, in the order given. The demonstrate agent
  // joins them unless the caller gave none, or the body's Demonstration section says there is no surface: that is decided
  // by the caller, once.
  const { demonstrate, skipped = null, leakCheck } = options;
  const leakCalls =
    leakCheck === undefined
      ? []
      : ([
          [leakCheck, { diff: run.intake.files['diff.patch'], base, thresholds: { leakYes: run.settings.leakYes } }],
        ] as const);
  const reviewers = options.reviewers.map(({ stage }) => [stage, reviewing] as const);
  const shows = demonstrate !== undefined && skipped === null;
  const group = [
    [validate],
    ...leakCalls,
    ...(shows ? ([[demonstrate, reading]] as const) : []),
    ...reviewers,
  ] as const;
  const [validated, ...results] = (await run.all(group as never)) as unknown as [
    Awaited<ReturnType<typeof run.all<readonly [readonly [typeof validate]]>>>[0],
    ...unknown[],
  ];
  const rest = leakCheck === undefined ? results : results.slice(1);
  const leaks = {
    output: leakCheck === undefined ? NO_LEAKS : (results[0] as { output: z.infer<typeof Leaks> }).output,
  };
  let demonstration: z.infer<typeof Demonstrated> = { criteria: [], skipped: NO_SURFACE, transcript: '' };
  let reviews = rest as Result<ReturnType<typeof reviewer<string>>>[];
  if (shows) {
    const [shown, ...others] = rest as [
      { outcome: 'blocked'; reason: string } | { outcome: 'done'; output: z.infer<typeof Demonstrated> },
      ...Result<ReturnType<typeof reviewer<string>>>[],
    ];
    if (shown.outcome === 'blocked') return handOff(`demonstrate blocked: ${shown.reason}`);
    demonstration = shown.output;
    reviews = others;
  } else if (skipped !== null) {
    demonstration = { criteria: [], skipped, transcript: '' };
  }
  if (validated.outcome === 'failed' && validated.output.baseRed) {
    return run.fail(`${baseBranch} is red: ${redTests(validated.output)}`);
  }
  const findings: z.infer<typeof NumberedFinding>[] = [];
  if (validated.outcome === 'failed') {
    const { uncommitted, verify } = validated.output;
    findings.push({
      id: 'V1',
      source: 'validate',
      severity: 'high',
      file: uncommitted[0] ?? '',
      title: verify.ok ? 'Files left uncommitted' : `\`${gateCommand}\` fails`,
      detail: [verify.ok ? '' : verify.tail, uncommitted.length > 0 ? `Uncommitted: ${uncommitted.join(', ')}` : '']
        .filter(Boolean)
        .join('\n\n'),
    });
  }
  // One finding per group the leak check made: a tracker-key prefix, a denylist term or a Jev line, however many hits.
  for (const [index, group] of leaks.output.groups.entries()) {
    const [first] = group.examples;
    const where = group.examples.map((each) => `${each.file}:${each.line}${each.match ? ` (${each.match})` : ''}`);
    const files = `${group.files} ${plural(group.files, 'file')}`;
    const occurrences = `${group.count} ${plural(group.count, 'occurrence')}`;
    const tracker = options.tracker === undefined ? 'ADW' : options.tracker;
    const rule = leakRule(tracker);
    const search = `\`git diff ${base}...HEAD\``;
    findings.push({
      id: `L${index + 1}`,
      source: 'leak-check',
      severity: 'high',
      file: first ? `${first.file}:${first.line}` : '',
      title:
        group.kind === 'key'
          ? `A tracker key other than ${tracker ?? "the repository's own"}: prefix ${group.prefix}, ${occurrences} in ${files}`
          : group.kind === 'jev'
            ? 'Jev reads a line as naming another project'
            : `A term from the private denylist: ${occurrences} in ${files}`,
      // Denylist and Jev findings name the line, never its potentially private text.
      detail:
        group.kind === 'key'
          ? `The change adds ${group.count} tracker ${plural(group.count, 'key')} with the prefix ${group.prefix} in ${files}, such as ${where.join(', ')}. These are examples: find every one in ${search} with the pattern \`\\b${group.prefix}-\\d+\\b\`. ${rule}`
          : group.kind === 'jev'
            ? `${first?.file}:${first?.line}: the leak check's Jev pass answers yes at ${group.yes} (hit from ${leaks.output.jev.threshold}). ${rule}`
            : `The change adds a term on the leak denylist ${group.count} ${plural(group.count, 'time')} in ${files}, such as ${where.join(', ')}. These are examples: read them to see the term, then find every added line that holds it in ${search}. ${rule}`,
    });
  }
  const summaries: ({ lens: z.infer<typeof Lens> } & Pick<z.infer<typeof Reviewed>, 'summary' | 'coverage'>)[] = [];
  const nits: z.infer<typeof ReviewRecord>['nits'] = [];
  for (const [index, reviewed] of reviews.entries()) {
    const lens = options.reviewers[index]?.lens ?? 'bugs';
    if (reviewed.outcome === 'blocked') return handOff(`review-${lens} blocked: ${reviewed.reason}`);
    summaries.push({ lens, summary: reviewed.output.summary, coverage: reviewed.output.coverage });
    // A reviewer is asked for medium and above; a low finding it submits anyway never reaches triage or the judge,
    // and is listed in the report as one of its nits, after the ones it named, three at most.
    const lows = reviewed.output.findings
      .filter((each) => each.severity === 'low')
      .map(({ file, title, detail }) => ({ file, title, detail }));
    for (const nit of [...(reviewed.output.nits ?? []), ...lows].slice(0, NITS)) nits.push({ lens, ...nit });
    for (const finding of reviewed.output.findings.filter((each) => each.severity !== 'low')) {
      findings.push({
        ...finding,
        id: `R${findings.filter((each) => each.id.startsWith('R')).length + 1}`,
        source: lens,
      });
    }
  }

  // The demonstration is evidence for the judge, not a source of findings: the judge may raise a criterion it didn't show.
  // A skip reaches it as NO_SURFACE: the body's words are untrusted, and the brief holds them wrapped.
  // The judge decides what each finding becomes, and which reviews it can't trust. It runs with no findings too: a
  // clean review is only as good as what its coverage says it checked.
  const triaged = await run.stage(jevTriage, {
    findings: { findings },
    diff: run.intake.files['diff.patch'],
    thresholds: {
      triageYes: run.settings.triageYes,
      triageNo: run.settings.triageNo,
      triageChoice: run.settings.triageChoice,
    },
  });
  const triage: z.infer<typeof Triaged> = triaged.output;
  const judged = await run.stage(judge, {
    triage,
    criteria: picked.output,
    brief,
    requirements: reading.requirements,
    diff: run.intake.files['diff.patch'],
    findings: { findings },
    evidence: {
      validation: validated.output,
      demonstration: shows ? demonstration : { ...demonstration, skipped: NO_SURFACE },
      reviews: summaries,
    },
  });
  if (judged.outcome === 'blocked') return handOff(`judge blocked: ${judged.reason}`);
  // An entry the judge proposed for the memory goes to the standing memory pull request. Nothing it returns changes the review.
  const proposed = judged.files['memory-proposal.json'];
  if (proposed !== undefined) {
    await run.stage(
      proposeMemory,
      { memory: 'review', proposal: proposed, thresholds: { leakYes: run.settings.leakYes } },
      { onError: 'return' },
    );
  }
  // A criterion the judge raised: the demonstration didn't show it and no test does. Each is a high finding the fix pass
  // takes, decided `fix` here, after the reviewers' findings; it never reaches triage or the judge's findings.
  const raised = (judged.output.raised ?? []).map((each, index) => ({
    finding: {
      id: `D${index + 1}`,
      source: 'demonstrate' as const,
      severity: 'high' as const,
      file: '',
      title: `Not shown: ${each.criterion}`,
      detail: each.test,
    },
    decision: {
      finding: `D${index + 1}`,
      verdict: 'fix' as const,
      rationale: 'Raised by the judge: no test shows this criterion.',
      ticket: null,
    },
  }));
  for (const each of raised) findings.push(each.finding);
  // Every picked criterion needs an answer; an answer for an id that wasn't picked is ignored.
  const answers = new Map((judged.output.criteria ?? []).map((each) => [each.id, each]));
  const unanswered = picked.output.criteria.filter((each) => !answers.has(each.id)).map((each) => each.id);
  if (unanswered.length > 0) return run.fail(`judge left criterion ${unanswered.join(', ')} without a verdict`);
  // A criterion the judge failed is a high finding the fix pass takes, decided `fix`, after the `D<n>` ones. It names no
  // file: the criteria file is the rule, not where the problem is, and it is no gate file the fix agent is kept from.
  const failedCriteria = picked.output.criteria
    .filter((each) => answers.get(each.id)?.verdict === 'fail')
    .map((each, index) => ({
      finding: {
        id: `K${index + 1}`,
        source: 'criteria' as const,
        severity: 'high' as const,
        file: '',
        title: `Criterion ${each.id} fails: ${each.rule}`,
        detail: answers.get(each.id)?.evidence ?? '',
      },
      decision: {
        finding: `K${index + 1}`,
        verdict: 'fix' as const,
        rationale: `Failed criterion ${each.id}.`,
        ticket: null,
      },
    }));
  for (const each of failedCriteria) findings.push(each.finding);
  const overridden = new Set(judged.output.decisions.map((decision) => decision.finding));
  const judgement: z.infer<typeof Judgement> = {
    ...judged.output,
    decisions: [
      ...triage.decided
        .filter((decision) => !overridden.has(decision.finding))
        .map((decision) => ({ ...decision, ticket: null })),
      ...judged.output.decisions,
      ...raised.map((each) => each.decision),
      ...failedCriteria.map((each) => each.decision),
    ],
  };
  const decided = new Map(judgement.decisions.map((each) => [each.finding, each]));
  const undecided = findings.filter((finding) => !decided.has(finding.id)).map((finding) => finding.id);
  if (undecided.length > 0) return run.fail(`judge left ${undecided.join(', ')} undecided`);
  // Every finding here is at medium or above: reviewers' low findings are dropped above, and check-fix's below.
  const kept = findings.filter((finding) => decided.get(finding.id)?.verdict === 'fix');
  let targets = kept;
  const tickets: z.infer<typeof FollowUp>[] = [];
  for (const decision of judgement.decisions) {
    if (decision.verdict === 'ticket' && decision.ticket !== null)
      tickets.push({ ...decision.ticket, fromReview: true });
  }
  const { thin } = judgement;

  // Fix, then ask Jev about the targets as a hint, and check the fixes with the agent beside a fresh validation, up to
  // FIX_PASSES passes. Open targets, new agent findings at medium or above, and failed validation go to the next pass.
  // A pass that commits nothing, rewrites no description and leaves the same findings open ends the loop.
  const rounds: z.infer<typeof ReviewRecord>['rounds'] = [];
  let open: z.infer<typeof ReviewRecord>['open'] = [];
  let resolved = targets.length === 0;
  let description: string = run.input.body;
  // What a validation failed on: a pass that fixes one failing test and meets another has changed something.
  const failure = (validation: typeof validated) =>
    validation.outcome === 'failed'
      ? JSON.stringify([
          validation.output.uncommitted,
          validation.output.verify.failures ?? validation.output.verify.tail,
        ])
      : null;
  let before = { ids: new Set(targets.map((target) => target.id)), failed: failure(validated) };
  if (!resolved) {
    for (const iteration of run.loop('fix', { max: FIX_PASSES, feedback: FixFeedback, resume: true })) {
      const round = rounds.length + 1;
      const fixed = await run.stage(fix, {
        requirements: reading.requirements,
        findings: { findings: targets },
        feedback: iteration.previous,
        ticketKey,
        base,
        description,
      });
      if (fixed.outcome === 'blocked') return handOff(`fix blocked: ${fixed.reason}`);
      // A body the same as the description the host holds changes nothing, though the update still sends it.
      const rewritten = fixed.output.body !== null && fixed.output.body !== description;
      // A finding about the description is fixed by rewriting it: the agent can't call the code host, so a script does.
      if (fixed.output.body !== null) {
        const updated = await run.stage(updateDescription, { pr: number, body: fixed.output.body });
        if (updated.outcome === 'failed') return run.fail('update-description failed');
        description = updated.output.body;
      }
      // check-fix judges a finding about the description against the body the host holds, rewritten this pass or not.
      const described = targets.some((target) => target.about === 'description') ? description : undefined;
      // Jev's answers are a hint for check-fix, which runs on every pass: a clear yes never stands in for it.
      const asked = await run.stage(jevFix, {
        findings: { findings: targets },
        fixed: fixed.output,
        since,
        thresholds: { clearYes: run.settings.clearYes },
      });
      const [agent, again] = await run.all([
        [
          checkFix,
          { findings: { findings: targets }, fixed: fixed.output, since, jev: asked.output, description: described },
        ],
        [validate],
      ]);
      if (agent.outcome === 'blocked') return handOff(`check-fix blocked: ${agent.reason}`);
      const checked = agent.output;
      if (again.outcome === 'failed' && again.output.baseRed)
        return run.fail(`${baseBranch} is red: ${redTests(again.output)}`);
      rounds.push({ round, fixed: fixed.output, checked, validated: again.outcome === 'passed' });

      const items = new Map(checked.items.map((each) => [each.finding, each]));
      const unresolved = targets
        .filter((target) => items.get(target.id)?.resolved !== true)
        .map((target) => ({
          finding: target.id,
          detail: items.get(target.id)?.detail ?? 'check-fix did not report it',
        }));
      const fresh = checked.findings
        .filter((finding) => finding.severity !== 'low')
        .map((finding, index) => ({ ...finding, id: `F${round}-${index + 1}`, source: 'check-fix' as const }));
      open = [
        ...unresolved,
        ...fresh.map((finding) => ({ finding: finding.id, detail: finding.title })),
        ...(again.outcome === 'failed'
          ? [{ finding: 'validate', detail: again.output.verify.tail.split('\n')[0] ?? '' }]
          : []),
      ];
      findings.push(...fresh);
      if (open.length === 0) {
        resolved = true;
        break;
      }
      const changed = rewritten || fixed.output.fixes.some((each) => each.commit !== null);
      const failed = failure(again);
      const same =
        fresh.length === 0 &&
        failed === before.failed &&
        unresolved.length === before.ids.size &&
        unresolved.every((each) => before.ids.has(each.finding));
      // Another pass would meet the same findings with nothing changed: report them as they are.
      if (!changed && same) break;
      before = { ids: new Set([...unresolved.map((each) => each.finding), ...fresh.map((each) => each.id)]), failed };
      // A failed last pass would fail the run with the loop exceeded: break instead, so the open findings are
      // pushed and reported below.
      if (round === FIX_PASSES) break;
      targets = [...targets, ...fresh];
      iteration.fail({ open: unresolved, fresh, validation: again.outcome === 'failed' ? again.output : null });
    }
  }

  // Push the fixes, file the tickets, put the demonstration on the ticket, comment the review.
  const pushed = await run.stage(push, { since });
  if (tickets.length > 0) {
    await run.stage(fileFollowUps, {
      followUps: { followUps: tickets },
      pr: pullRequest,
      origin: `the review of pull request #${number}`,
    });
  }
  if (ticketKey !== undefined && options.attachDemonstration !== undefined) {
    await options.attachDemonstration(demonstration, ticketKey, pullRequest);
  }
  // A changed review prompt or review settings file is replayed once, on the head pushed above, and the scores go to the
  // report. A replay stands in for a person only when the gate files are all review settings files, it was clean with
  // nothing dropped, and the head is the one it ran on; the gate-files stage decides that below.
  const changes = await run.stage(replayChanges, { base });
  let replayed: z.infer<typeof Replayed> | undefined;
  if (changes.output.paths.length > 0) {
    const scored = await run.stage(setReplay, { changes: changes.output }, { onError: 'return' });
    replayed =
      scored.outcome === 'error'
        ? {
            paths: changes.output.paths,
            clean: false,
            reason: `the set-replay stage ended in error: ${scored.reason}`,
            base: null,
            changed: null,
            dropped: [],
            costMarginPercent: 0,
            capUsd: 0,
            spentUsd: null,
          }
        : scored.output;
  }
  await run.stage(report, {
    record: {
      findings,
      judgement,
      rounds,
      resolved,
      open,
      nits,
      thin,
      criteria: picked.output.criteria.map((each) => ({
        id: each.id,
        file: each.file,
        rule: each.rule,
        verdict: answers.get(each.id)?.verdict ?? 'pass',
        evidence: answers.get(each.id)?.evidence ?? '',
      })),
      jevIncomplete: (leakCheck === undefined ? [] : [{ stage: 'leak-check', jev: leaks.output.jev }]).flatMap(
        ({ stage, jev }) => (jev.failed ? [{ stage, note: jev.note }] : []),
      ),
      ...(replayed === undefined ? {} : { replay: replayed }),
    },
    pr: pullRequest,
    label: options.label,
  });
  if (!resolved)
    return run.handOver(`review: ${open.length} still open after ${rounds.length} fix rounds`, { nextStep });
  if (thin.length > 0) {
    return run.handOver(`review: ${thin.map((each) => `review-${each.lens}`).join(', ')} too thin to trust`, {
      nextStep,
    });
  }
  // A person merges: the pushed head is the reviewed one, and nothing lands.
  if (options.reviewed !== undefined) {
    const left = await run.stage(reviewed, {
      pr: pullRequest,
      label: options.label,
      reviewed: options.reviewed,
      headSha: pushed.output.headSha,
    });
    return { merged: null, reviewed: left.output.labelled, pushed: pushed.output.pushed, tickets: tickets.length };
  }

  // Merge once the checks on the pushed head pass. Landing has LAND_PASSES merges of its own, whatever the fix rounds
  // used: a retry merges the base in, then red checks go to fix as findings. Each is validated, a failed validation
  // going to fix too, then pushed. Anything a pass can't fix blocks the next merge, which comments it and fails, as
  // the last merge does instead of retrying.
  let merges = 0;
  let headSha = pushed.output.headSha;
  let blocked: string | undefined;
  const landing: string[] = [];
  for (const attempt of run.loop('land', { max: LAND_PASSES })) {
    const ended = await options.beforeMerge?.(headSha);
    if (ended !== undefined) return ended;
    const gated = await run.stage(gateFiles, {
      pr: pullRequest,
      headSha,
      replay: { head: pushed.output.headSha, result: replayed ?? null },
    });
    if (gated.output.handOver !== null) return handOff(gated.output.handOver);
    merges++;
    const merged = await run.stage(merge, {
      pr: pullRequest,
      headSha,
      label: options.label,
      lastTry: merges === LAND_PASSES,
      landing,
      ...(blocked === undefined ? {} : { blocked }),
    });
    if (merged.outcome === 'failed') return run.fail(`merge: ${merged.output.reason}`);
    const { retry, failed, rerun } = merged.output;
    if (rerun.length > 0) landing.push(`reran ${rerun.join(', ')} once: still red`);
    if (retry === null) return { merged: merged.output, pushed: pushed.output.pushed, tickets: tickets.length };
    blocked = undefined;
    // Either retry merges the base in first, so a fix for red checks is made on the base it will land on.
    const synced = await run.stage(syncBase, {
      pr: pullRequest,
      ...(ticketKey === undefined ? {} : { ticketKey }),
    });
    // Rejected with the base already in, the merge has nothing a pass can fix.
    if (retry === 'base' && !synced.output.moved) {
      blocked = merged.output.reason;
      continue;
    }
    if (synced.output.conflicts.length > 0) {
      const resolved = await run.stage(resolveConflicts, {
        requirements: reading.requirements,
        synced: synced.output,
      });
      if (resolved.outcome === 'blocked' || resolved.output.commit === null) {
        blocked = `the conflicts with the base in ${synced.output.conflicts.join(', ')} weren't resolved`;
        continue;
      }
      landing.push(`merged the base in, resolving conflicts in ${synced.output.conflicts.join(', ')}`);
    } else if (synced.output.moved) landing.push('merged the base in');
    const targets: z.infer<typeof NumberedFinding>[] =
      retry === 'checks'
        ? failed.map((check, index) => ({
            id: `C${merges + 1}-${index + 1}`,
            source: 'checks' as const,
            severity: 'high' as const,
            file: '',
            title: `Check ${check.name} fails`,
            detail: [check.url ?? '', check.log].filter(Boolean).join('\n\n'),
          }))
        : [];
    // A failed validation, or the failed checks, go to fix in this pass.
    const validated = targets.length === 0 ? await run.stage(validate) : undefined;
    if (validated?.outcome === 'failed') {
      targets.push({
        id: `V${merges + 1}`,
        source: 'validate',
        severity: 'high',
        file: validated.output.uncommitted[0] ?? '',
        title: `\`${gateCommand}\` fails`,
        detail: validated.output.verify.tail,
      });
    }
    if (targets.length > 0) {
      const fixed = await run.stage(fix, {
        requirements: reading.requirements,
        findings: { findings: targets },
        ticketKey,
        base,
        description,
      });
      if (fixed.outcome === 'blocked') {
        blocked = `fix blocked: ${fixed.reason}`;
        continue;
      }
      const commits = fixed.output.fixes.filter((each) => each.commit !== null).length;
      const what =
        retry === 'checks' ? `the failed checks ${failed.map((each) => each.name).join(', ')}` : 'validation';
      landing.push(`fixed ${what} in ${commits} commit${commits === 1 ? '' : 's'}`);
      const again = await run.stage(validate);
      if (again.outcome === 'failed') {
        blocked = `validation failed after the fix: ${again.output.verify.tail.split('\n')[0] ?? ''}`;
        continue;
      }
    }
    headSha = (await run.stage(push, { since: headSha })).output.headSha;
    attempt.fail();
  }
  return run.fail('merge: no landing pass left');
}
