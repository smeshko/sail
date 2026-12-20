// groom: a groom-labelled ticket in, one comment out, and for a ticket worth doing, its plan. The ticket is read without
// a claim, so it stays where it is unless groom cancels it, merges it into another, or marks it a duplicate. Two agent
// checks and a Jev ranking look at it (duplicates and worth at once, worth also asking whether it is stale; then open
// questions, only when worth keeps the ticket; none of the three runs on a ticket whose `## Rulings` answer every open
// question the last grooming asked, as the rulings stage finds by asking Jev; Jev is also asked first in the worth and
// questions checks, in shadow mode: the jev-settled stage records what it would have settled and whether each agent
// agreed, and the agents still run unless the settings' `jevFirst.settle` is on); a judge writes the report, chooses actions
// from a fixed set and confirms the open questions. A ticket that survives them with none open is planned, as the
// factory's plan stage did, and a plan that leaves no question open is attached to the ticket. Before it is, the overlap
// stage reads the plans of the other open `planned` tickets, and the ticket is blocked by the one whose plan changes a
// file its own plan changes (the plan attached last among several), so the factory implements the two in order rather
// than into pull requests that conflict. Before the judge, the ticket-route stage asks Jev which ticket route the ticket
// takes (`ticket-routes.json`, in order); the judge names it only when Jev's answer isn't clear, and the catch-all
// takes it when neither does. A route with no plan (`chore`) ends the run at act with its labels, and a planned ticket's
// comment names its route too. A plan-driven ticket with an open prerequisite is judged but not planned: it ends
// `groomed` with its prerequisites named, and the triage workflow puts `groom` back once they are done. The act step applies what
// the workflow lets through, attaches the plan, comments the report, takes the `groom` label off and puts `groomed` (an
// action ended the ticket), `open-questions` (a person must answer, then put `groom` back), `chore` (a ticket route with no
// plan) or `planned` and `factory` (the plan-driven route) on, or `manual` for a ticket the judge splits: act files its
// slices as tickets of their own, each related to it and blocked by the one before, and it waits on the last, with no plan,
// so the watcher grooms each ticket once and the factory implements the plan. A stage that ends blocked hands the ticket
// to a person instead (the hand-over-ticket stage): the `groom` label comes off and `needs-human` goes on, with the
// state left alone. Composition only: every contract lives on its stage. groom() builds it from a repository's arguments
// (lib/builder.ts): its labels name the designation label and the labels act puts on; with none it is sail's own.
import { workflow, type z } from 'sail';
import {
  type BuilderArguments,
  builderRun,
  builderSettings,
  customLabels,
  workflowConventions,
} from '../../lib/builder';
import { handOverTicket } from '../../stages/hand-over-ticket/stage';
import { proposeMemory } from '../../stages/propose-memory/stage';
import { readTicket } from './intake';
import {
  type Decision,
  type Findings,
  type LabelGroups,
  SAIL_LABEL_GROUPS,
  Settings,
  type SettledQuestionsInput,
  type SettledWorthInput,
  strayLabels,
  type TicketRouted,
  type Verdict,
  type Worth,
} from './schemas';
import { rulings } from './stages/00-rulings/stage';
import { duplicates } from './stages/01-duplicates/stage';
import { jevWorth } from './stages/02-jev-worth/stage';
import { worth } from './stages/02-worth/stage';
import { jevQuestions } from './stages/04-jev-questions/stage';
import { questions } from './stages/04-questions/stage';
import { decide } from './stages/05-decide/stage';
import { jevSettled } from './stages/05-jev-settled/stage';
import { ticketRoute } from './stages/05-ticket-route/stage';
import { plan } from './stages/06-plan/stage';
import { overlap } from './stages/07-overlap/stage';
import { act } from './stages/08-act/stage';

/**
 * What `decide` and `limit()` see when the rulings stage skipped the three checks: no candidates, a `keep` at full
 * confidence that is not stale, and no questions. With no evidence for it, a cancel, a merge and a duplicate are all held.
 */
const SKIPPED: z.infer<typeof Findings> = {
  duplicates: { candidates: [] },
  worth: {
    verdict: 'keep',
    confidence: 1,
    why: "The duplicates, worth and questions checks were skipped: the ticket's rulings answer every open question the last grooming asked.",
    merges: [],
    stale: false,
    staleEvidence: '',
  },
  questions: { questions: [] },
};

/** The fewest and the most slices one split files. */
const MIN_SLICES = 2;
const MAX_SLICES = 5;

type Action = z.infer<typeof Decision>['actions'][number];

/** What the workflow knows besides the judge's actions: the checks' findings and the intake's ticket keys. */
interface Context {
  readonly findings: z.infer<typeof Findings>;
  readonly ticketKey: string;
  /** The open tickets the intake listed: the only other ends an action may have. */
  readonly others: readonly string[];
  /** The tickets never canceled or merged away: started ones and epics. */
  readonly kept: readonly string[];
  /** Whether a review filed the ticket, which lowers the bar a cancel must clear. */
  readonly fromReview: boolean;
  /** The ticket this one is a slice of, and the tickets of the same split: its origin, its siblings and its own slices. */
  readonly split: { readonly from: string | null; readonly family: readonly string[] };
  /** groom's `settings.json`, as the run header recorded it. */
  readonly settings: z.infer<typeof Settings>;
  /** The label groups a `labels` action's labels must come from. */
  readonly labelGroups: z.infer<typeof LabelGroups>;
}

/**
 * Why `key` falls short of a merge with the ticket, or undefined when a check named it high enough: the worth check at
 * the settings' `mergeConfidence`, or the duplicates check at its `duplicateConfidence`.
 */
function shortOfMerge(
  findings: z.infer<typeof Findings>,
  key: string,
  settings: z.infer<typeof Settings>,
): string | undefined {
  const { mergeConfidence, duplicateConfidence } = settings;
  const worth = findings.worth.merges.filter((each) => each.ticketKey === key).map((each) => each.confidence);
  const named = findings.duplicates.candidates.filter((each) => each.ticketKey === key).map((each) => each.confidence);
  if (worth.length === 0 && named.length === 0) return `${key} not named by the worth or duplicates check`;
  if (worth.some((each) => each >= mergeConfidence) || named.some((each) => each >= duplicateConfidence)) {
    return undefined;
  }
  const said = [
    ...(worth.length > 0 ? [`worth ${Math.max(...worth).toFixed(2)}, under ${mergeConfidence.toFixed(2)}`] : []),
    ...(named.length > 0
      ? [`duplicates ${Math.max(...named).toFixed(2)}, under ${duplicateConfidence.toFixed(2)}`]
      : []),
  ];
  return `${key} at ${said.join('; ')}`;
}

/** Why the workflow holds back the merge, or undefined when it lets it through. */
function heldMerge(action: Extract<Action, { kind: 'merge' }>, context: Context): string | undefined {
  const { ticketKey, others, kept, findings, settings } = context;
  const tickets = [action.into, ...action.absorb];
  if (action.absorb.length === 0) return 'absorbs no ticket';
  if (!tickets.includes(ticketKey)) return 'leaves this ticket out';
  if (new Set(tickets).size !== tickets.length) return 'names a ticket twice';
  if (action.absorb.length > settings.maxAbsorbed)
    return `absorbs ${action.absorb.length}, over ${settings.maxAbsorbed}`;
  const strangers = tickets.filter((key) => key !== ticketKey && !others.includes(key));
  if (strangers.length > 0) return `${strangers.join(', ')} not an open ticket the intake listed`;
  const held = action.absorb.filter((key) => kept.includes(key));
  if (held.length > 0) return `${held.join(', ')} started or an epic`;
  const kin = tickets.filter((key) => context.split.family.includes(key));
  if (kin.length > 0) return `${kin.join(', ')} of the same split as this ticket`;
  for (const key of tickets.filter((each) => each !== ticketKey)) {
    const short = shortOfMerge(findings, key, settings);
    if (short !== undefined) return short;
  }
  return undefined;
}

/**
 * Why the workflow holds back the split on its own, or undefined: a started ticket or an epic, a slice of another
 * split, or a size outside two to five.
 */
function heldSplit(action: Extract<Action, { kind: 'split' }>, context: Context): string | undefined {
  if (context.kept.includes(context.ticketKey)) return 'started or an epic';
  if (context.split.from !== null) return `a slice of ${context.split.from}`;
  const count = action.slices.length;
  if (count < MIN_SLICES) return `${count} slice${count === 1 ? '' : 's'}, under ${MIN_SLICES}`;
  if (count > MAX_SLICES) return `${count} slices, over ${MAX_SLICES}`;
  return undefined;
}

/** Why the workflow holds back the cancel, or undefined when it lets it through. */
function heldCancel(context: Context): string | undefined {
  const { worth: judged } = context.findings;
  if (context.kept.includes(context.ticketKey)) return 'started or an epic';
  if (judged.stale) return undefined;
  const bar = context.fromReview ? context.settings.reviewCancel : context.settings.cancel;
  if (judged.verdict === 'cancel' && judged.confidence >= bar.cancel) return undefined;
  if (judged.verdict === 'keep' && judged.confidence < bar.keep) return undefined;
  const needed = judged.verdict === 'cancel' ? `under ${bar.cancel.toFixed(2)}` : `at or over ${bar.keep.toFixed(2)}`;
  return `the worth check gave ${judged.verdict} at ${judged.confidence.toFixed(2)}, ${needed}, and the ticket is not stale`;
}

/**
 * Splits the judge's actions into those to apply and those to report, and picks the label the ticket ends with, before
 * any plan: `groomed` once an action ends the ticket, `manual` once the judge rules it a person's work, `open-questions` while the
 * judge confirmed any, and `planned` otherwise, which the planner's own questions can still turn into `open-questions`. A
 * `duplicate`, a `cancel` or a `merge` that absorbs this ticket ends it, and no other of them applies after that; a
 * ticket that survives a merge is never canceled. A `cancel` passes the worth check's numbers as the settings' `cancel` says, a `merge`
 * as its `mergeConfidence` and `duplicateConfidence` say,
 * never for a kept ticket, and one `merge` and one `labels` apply per run, a `labels` only when each of its labels is its
 * group's. An `edit` that names nothing to change is reported. A relation of any kind (`related`, `blocks`, `blocked_by`) is applied only to one of `others`,
 * never to `ticketKey` itself: the judge and the checks read the ticket's text, which can name any key. A planned ticket
 * is also blocked by the open planned ticket whose plan shares a file with its own, which the workflow adds after the
 * plan is written, under the same rule. One `split` applies per run, last, and ends the run `manual` with no plan: of two to
 * five slices, never for a started ticket or an epic, never after a merge, a cancel or a duplicate that applied, and a
 * `cancel`, a `duplicate` or a `merge` after it is reported with `the ticket is split`. A slice is never split again, and
 * never merged with, or marked a duplicate of, its origin, its sibling slices or its own slices.
 */
function limit(decision: z.infer<typeof Decision>, context: Context): z.infer<typeof Verdict> {
  const { ticketKey, others, kept, findings, settings } = context;
  const apply: z.infer<typeof Verdict>['apply'] = [];
  const reported: string[] = [];
  /** Why the ticket is gone once an action ends it. */
  let ended: string | undefined;
  /** The split kept: it applies last, after every other action. */
  let split: Extract<Action, { kind: 'split' }> | undefined;
  for (const action of decision.actions) {
    if (action.kind === 'edit') {
      if (action.title === undefined && action.description === undefined) {
        reported.push('edit (names neither a title nor a description)');
      } else {
        apply.push(action);
      }
      continue;
    }
    if (action.kind === 'labels') {
      const stray = strayLabels(action.set, context.labelGroups);
      if (apply.some((each) => each.kind === 'labels')) reported.push('labels (the labels are already set)');
      else if (stray.length > 0) reported.push(`labels (${stray.join('; ')})`);
      else apply.push(action);
      continue;
    }
    if (action.kind === 'manual') {
      if (ended !== undefined) reported.push(`manual (${ended})`);
      else if (apply.some((each) => each.kind === 'manual')) reported.push('manual (already ruled manual)');
      else apply.push(action);
      continue;
    }
    if (action.kind === 'cancel') {
      const survives = apply.some((each) => each.kind === 'merge' && each.into === ticketKey);
      const held =
        ended ??
        (split !== undefined ? 'the ticket is split' : survives ? 'the ticket survives a merge' : heldCancel(context));
      if (held === undefined) {
        apply.push(action);
        ended = 'the ticket is already canceled';
      } else {
        reported.push(`cancel (${held})`);
      }
      continue;
    }
    if (action.kind === 'split') {
      const held =
        split !== undefined
          ? 'a split is already applied'
          : apply.some((each) => each.kind === 'merge')
            ? 'a merge is already applied'
            : (ended ?? heldSplit(action, context));
      if (held === undefined) split = action;
      else reported.push(`split (${held})`);
      continue;
    }
    if (action.kind === 'merge') {
      const what = `merge of ${action.absorb.join(', ')} into ${action.into}`;
      const absorbsThis = action.absorb.includes(ticketKey);
      const held = apply.some((each) => each.kind === 'merge')
        ? 'a merge is already applied'
        : (ended ?? (split !== undefined ? 'the ticket is split' : heldMerge(action, context)));
      if (held === undefined) {
        apply.push(action);
        if (absorbsThis) ended = 'the ticket is already merged away';
      } else {
        reported.push(`${what} (${held})`);
      }
      continue;
    }
    const other = action.kind === 'duplicate' ? action.of : action.to;
    const what = action.kind === 'duplicate' ? `duplicate of ${other}` : `${action.kind} ${other}`;
    if (other === ticketKey) {
      reported.push(`${what} (this ticket itself)`);
      continue;
    }
    if (!others.includes(other)) {
      reported.push(`${what} (not an open ticket the intake listed)`);
      continue;
    }
    if (action.kind !== 'duplicate') {
      apply.push(action);
      continue;
    }
    const named = findings.duplicates.candidates.find((candidate) => candidate.ticketKey === action.of);
    if (context.split.family.includes(action.of)) {
      reported.push(`duplicate of ${action.of} (of the same split as this ticket)`);
    } else if (named === undefined) {
      reported.push(`duplicate of ${action.of} (not named by the duplicates check)`);
    } else if (named.confidence < settings.duplicateConfidence) {
      reported.push(
        `duplicate of ${action.of} (confidence ${named.confidence.toFixed(2)}, under ${settings.duplicateConfidence.toFixed(2)})`,
      );
    } else if (kept.includes(ticketKey)) {
      reported.push(`duplicate of ${action.of} (started or an epic)`);
    } else if (ended !== undefined || split !== undefined) {
      const why = apply.some((each) => each.kind === 'duplicate')
        ? 'a duplicate is already marked'
        : (ended ?? 'the ticket is split');
      reported.push(`duplicate of ${action.of} (confidence ${named.confidence.toFixed(2)}, ${why})`);
    } else {
      apply.push(action);
      ended = 'the ticket is already marked a duplicate';
    }
  }
  // An ending action wins over a manual ruling applied before it.
  if (split !== undefined) apply.push(split);
  const ruled = ended === undefined && apply.some((each) => each.kind === 'manual' || each.kind === 'split');
  if (ended !== undefined && apply.some((each) => each.kind === 'manual')) {
    reported.push(`manual (${ended})`);
    for (let index = apply.length - 1; index >= 0; index--) if (apply[index]?.kind === 'manual') apply.splice(index, 1);
  }
  const questions = ended === undefined && !ruled ? decision.questions : [];
  const outcome =
    ended !== undefined ? 'groomed' : ruled ? 'manual' : questions.length > 0 ? 'open-questions' : 'planned';
  return { apply, reported, questions, outcome, plan: null };
}

/**
 * The ticket route a ticket that would be planned takes: Jev's when the ticket-route stage named one, else the judge's
 * when it names an entry of the criteria file, else the catch-all, the last entry.
 */
function routeOf(
  routed: z.infer<typeof TicketRouted>,
  decision: z.infer<typeof Decision>,
): NonNullable<z.infer<typeof Verdict>['route']> & { plan: boolean } {
  const plans = (name: string) => routed.routes.find((entry) => entry.route === name)?.plan ?? true;
  if (routed.route !== null) {
    const { route, reason, yes } = routed.route;
    return { route, reason, by: 'jev', yes, plan: plans(route) };
  }
  const named = decision.route;
  if (named !== undefined && routed.routes.some((entry) => entry.route === named.route)) {
    return { route: named.route, reason: named.reason, by: 'decide', yes: null, plan: plans(named.route) };
  }
  const fallback = routed.routes.at(-1);
  return {
    route: fallback?.route ?? 'factory',
    reason: 'neither Jev nor the judge named a ticket route',
    by: 'default',
    yes: null,
    plan: fallback?.plan ?? true,
  };
}

/** groom's arguments: the base every builder takes. Its labels are the ones its ticket routes and outcomes put on. */
export interface GroomArguments extends BuilderArguments {
  /**
   * The label groups a groomed ticket's labels come from: exactly one type, exactly one platform, at most one source.
   * sail's own, `SAIL_LABEL_GROUPS`, by default.
   */
  readonly labelGroups?: z.infer<typeof LabelGroups>;
  /**
   * Whether act moves a ticket it leaves ready for work (`routed` or `planned`) from an unstarted state, a backlog one
   * included, to the team's unstarted state, such as Todo: `sail port ticket-source update --state unstarted`. A held,
   * manual, open-questions or canceled ticket, and one already started, stays where it is. Off by default.
   */
  readonly moveReady?: boolean;
}

/** The groom workflow for a repository's arguments. */
export function groom(args: GroomArguments = {}) {
  const built = builderSettings(args);
  /** The designation label: a ticket carrying it is groomed, and the run takes it off. */
  const LABEL = built.labels.groom;
  const named = customLabels(built);
  const labelGroups = args.labelGroups ?? SAIL_LABEL_GROUPS;
  /** What decide is bound: the label groups, when they are not sail's. */
  const grouping = args.labelGroups === undefined ? {} : { labelGroups };
  /** What act is bound beside its label: the labels by role, when any is renamed, and the label groups when not sail's. */
  const labelling = {
    ...(named === undefined ? {} : { labels: named }),
    ...grouping,
    ...(args.moveReady === true ? { moveReady: true } : {}),
  };
  return workflow(
    'groom',
    {
      intake: readTicket,
      version: 15,
      settings: Settings,
      watch: { every: '15m', label: LABEL },
      // Three at a time (ADW-625). Two runs judging the same pair of tickets can race, so each could merge into the other:
      // lower it to 1 if that happens.
      maxConcurrentRuns: 3,
      // A judgment of a ticket needs nothing its prerequisites would deliver, so a ticket with an open prerequisite is judged all the same;
      // only its plan waits, until every prerequisite is done (a held plan).
      ignorePrerequisites: true,
      description:
        'judge a ticket for worth, staleness, merges, duplicates, labels and open questions, merge, cancel or label it, name its ticket route, then plan it for the factory unless its route needs no plan or a prerequisite is open, which holds the plan',
      ...workflowConventions(built),
    },
    async (given) => {
      const run = builderRun(given, built);
      const brief = run.intake.files['brief.md'];
      const others = run.intake.files['others.md'];
      const { ticketKey } = run.input;
      const handOff = async (reason: string) => {
        await run.stage(handOverTicket, { ticketKey, label: LABEL, reason, workflow: 'groom', unstart: false });
        return run.fail(reason);
      };

      const { settings } = run;
      const { jevFirst } = settings;
      const ruled = await run.stage(rulings, {
        ticket: run.intake.files['ticket.json'],
        thresholds: { ruledYes: settings.ruledYes },
      });
      let findings: z.infer<typeof Findings> = SKIPPED;
      // What the jev-settled stage records: set only when the checks ran, the questions one only when worth kept the ticket.
      let jevOnWorthChecked: z.infer<typeof SettledWorthInput> | null = null;
      let jevOnQuestions: z.infer<typeof SettledQuestionsInput> | null = null;
      if (!ruled.output.skip) {
        const ticket = run.intake.files['ticket.json'];
        const [dup, jevOnWorth] = await run.all([
          [
            duplicates,
            {
              ticket,
              others: run.intake.files['others.json'],
              thresholds: { rankLimit: settings.rankLimit, rankFloor: settings.rankFloor },
            },
          ],
          [jevWorth, { ticket, thresholds: { keep: jevFirst.keep, stale: jevFirst.stale } }],
        ]);
        // With the setting on, a clear keep Jev settles needs no worth agent and has no merge candidates.
        let earned: z.infer<typeof Worth>;
        let worthAgent: z.infer<typeof Worth> | null = null;
        if (jevFirst.settle && jevOnWorth.output.settles) {
          const [keepYes, staleYes] = jevOnWorth.output.answers.map((each) => each.yes);
          earned = {
            verdict: 'keep',
            confidence: keepYes ?? 0,
            why: `Jev settled the worth check: keep at ${keepYes}, stale at ${staleYes}. The worth agent did not run.`,
            merges: [],
            stale: false,
            staleEvidence: '',
          };
        } else {
          const asked = await run.stage(worth, { brief, others });
          if (asked.outcome === 'blocked') return handOff(`worth blocked: ${asked.reason}`);
          earned = worthAgent = asked.output;
        }

        // A ticket worth would cancel needs no questions asked of it: decide sees none.
        let open: z.infer<typeof Findings>['questions'] = { questions: [] };
        if (earned.verdict === 'keep') {
          const jev = await run.stage(jevQuestions, { ticket, thresholds: { none: jevFirst.none } });
          let agent: { questions: number } | null = null;
          if (!(jevFirst.settle && jev.output.settles)) {
            const asked = await run.stage(questions, { brief, others });
            if (asked.outcome === 'blocked') return handOff(`questions blocked: ${asked.reason}`);
            open = asked.output;
            agent = { questions: open.questions.length };
          }
          jevOnQuestions = { jev: jev.output, agent };
        }
        jevOnWorthChecked = { jev: jevOnWorth.output, agent: worthAgent };

        findings = {
          duplicates: dup.output,
          worth: earned,
          questions: open,
        };
      }
      const routed = await run.stage(ticketRoute, { ticket: run.intake.files['ticket.json'] });
      const decided = await run.stage(decide, { brief, others, findings, routes: routed.output, ...grouping });
      if (decided.outcome === 'blocked') return handOff(`decide blocked: ${decided.reason}`);
      // An entry decide proposed for the memory goes to the standing memory pull request. Nothing it returns changes the run.
      const proposed = decided.files['memory-proposal.json'];
      if (proposed !== undefined) {
        await run.stage(
          proposeMemory,
          { memory: 'groom', proposal: proposed, thresholds: { leakYes: settings.leakYes } },
          { onError: 'return' },
        );
      }
      if (jevOnWorthChecked !== null) {
        await run.stage(jevSettled, {
          settle: jevFirst.settle,
          worth: jevOnWorthChecked,
          questions: jevOnQuestions,
          confirmed: decided.output.questions.length,
        });
      }
      const report = decided.files['report.md'];
      const verdict = limit(decided.output, {
        findings,
        ticketKey,
        others: run.input.others,
        kept: run.input.kept,
        fromReview: run.input.fromReview,
        split: run.input.split,
        settings,
        labelGroups,
      });
      if (verdict.outcome !== 'planned') {
        const acted = await run.stage(act, {
          ticketKey,
          report,
          actions: verdict,
          label: LABEL,
          ...labelling,
          plan: undefined,
        });
        return acted.output;
      }

      // The ticket route: a route with no plan ends the run here, labelled with its own labels.
      const { plan: needsPlan, ...route } = routeOf(routed.output, decided.output);
      if (!needsPlan) {
        const acted = await run.stage(act, {
          ticketKey,
          report,
          actions: { ...verdict, outcome: 'routed', route },
          label: LABEL,
          ...labelling,
          plan: undefined,
        });
        return acted.output;
      }

      // A held plan: an open prerequisite blocks the ticket, so its plan waits for the code its prerequisites change. The
      // ticket ends `groomed` with its prerequisites named, and triage's regroom stage puts `groom` back once they are done.
      // A `blocked_by` this run applies counts too: it names one of `others`, which are all open.
      const added = verdict.apply.flatMap((each) => (each.kind === 'blocked_by' ? [each.to] : []));
      const waitingOn = [...new Set([...(run.input.waitingOn ?? []), ...added])];
      if (waitingOn.length > 0) {
        const acted = await run.stage(act, {
          ticketKey,
          report,
          actions: { ...verdict, outcome: 'groomed', route, waitsOn: waitingOn },
          label: LABEL,
          ...labelling,
          plan: undefined,
        });
        return acted.output;
      }

      // create-plan, for the ticket as the applied actions leave it. Its questions hold the plan back.
      const planned = await run.stage(plan, { brief, report, actions: verdict.apply });
      if (planned.outcome === 'blocked') return handOff(`plan blocked: ${planned.reason}`);
      const { questions: asked, ...written } = planned.output;
      if (asked.length > 0) {
        const acted = await run.stage(act, {
          ticketKey,
          report,
          actions: { ...verdict, questions: asked, outcome: 'open-questions' },
          label: LABEL,
          ...labelling,
          plan: undefined,
        });
        return acted.output;
      }

      // The plan is going to be attached: the ticket waits on the open planned ticket whose plan changes the same files.
      const found = await run.stage(overlap, { ticketKey, plan: planned.files['plan.md'] });
      const { blockedBy, why } = found.output;
      const waits =
        blockedBy !== null &&
        blockedBy !== ticketKey &&
        run.input.others.includes(blockedBy) &&
        !verdict.apply.some((each) => each.kind === 'blocked_by' && each.to === blockedBy);
      const apply: z.infer<typeof Verdict>['apply'] = waits
        ? [...verdict.apply, { kind: 'blocked_by', to: blockedBy, ...(why === null ? {} : { why }) }]
        : verdict.apply;
      const acted = await run.stage(act, {
        ticketKey,
        report,
        actions: { ...verdict, apply, plan: written, route },
        label: LABEL,
        ...labelling,
        plan: planned.files['plan.md'],
      });
      return acted.output;
    },
  );
}
