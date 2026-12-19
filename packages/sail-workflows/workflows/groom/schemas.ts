// groom's contracts, shared by its intake, stages and workflow: the ticket it reads, what each check finds, what the
// judge decides, what the planner wrote, which ticket's plan overlaps it, what the act step did, and whether the
// rulings stage found the ticket's rulings to answer every earlier open question (Ruled), and which ticket route Jev
// named for it (TicketRouted), whether Jev's answers would settle the worth or questions check (JevFirst), and the record of them beside the agents' verdicts (Settled).
import { untrusted, z } from 'sail';
import { PlanOutput } from '../../lib/plan';

export const GroomInput = z.object({
  ticketKey: z.string(),
  title: untrusted(),
  description: untrusted(),
  state: z.object({ type: z.string(), name: z.string() }),
  /** The ticket keys of the team's other open tickets, the only ones an action may relate the ticket to. */
  others: z.array(z.string()),
  /** The ticket keys, this one's among them, that groom never cancels or merges away: started tickets and epics. */
  kept: z.array(z.string()),
  /** True when the ticket carries `code-review`: a review filed it, not a person, so groom cancels it more readily. */
  fromReview: z.boolean(),
  /**
   * The ticket's split, from the origin lines act writes: `from`, the ticket it is a slice of (null for none), and
   * `family`, its origin, its sibling slices and its own slices, which groom never merges it with or marks it a
   * duplicate of.
   */
  split: z.object({ from: z.string().nullable(), family: z.array(z.string()) }),
  /**
   * The ticket's open prerequisites, each as its ticket key or `KEY (unreadable)`. Optional so a run journaled before
   * this field still replays; read as none when it is missing.
   */
  waitingOn: z.array(z.string()).optional(),
});

/**
 * Whether the duplicates, worth and questions checks can be skipped: the ticket's `## Rulings` answer every open
 * question the last grooming asked. `asked` says whether Jev answered, `note` why not skipped, `questions` how many
 * earlier questions were found, and `answers` Jev's probability of yes for each.
 */
export const Ruled = z.object({
  skip: z.boolean(),
  asked: z.boolean(),
  note: z.string(),
  threshold: z.number(),
  questions: z.number(),
  answers: z.array(z.object({ id: z.string(), yes: z.number() })),
});

/**
 * What the ticket-route stage found: the ticket routes of `ticket-routes.json` in order, with their criteria, Jev's
 * probability of yes for each criterion, and the ticket route Jev named, null when its answers aren't clear or it
 * couldn't be asked (`asked` false). `yes` and `no` are the thresholds, provisional.
 */
export const TicketRouted = z.object({
  asked: z.boolean(),
  note: z.string(),
  yes: z.number(),
  no: z.number(),
  routes: z.array(
    z.object({ route: z.string(), labels: z.array(z.string()), plan: z.boolean(), criterion: z.string().nullable() }),
  ),
  answers: z.array(z.object({ id: z.string(), yes: z.number() })),
  route: z.object({ route: z.string(), reason: z.string(), yes: z.number().nullable() }).nullable(),
});

/**
 * What Jev answered when asked whether it could settle a check before its agent: `asked` says whether it was reached,
 * `note` why not, `thresholds` the cut-offs in force, `answers` its probability of yes for each question, and `settles`
 * whether those answers clear the thresholds.
 */
export const JevFirst = z.object({
  asked: z.boolean(),
  note: z.string(),
  thresholds: z.record(z.string(), z.number()),
  answers: z.array(z.object({ id: z.string(), yes: z.number() })),
  settles: z.boolean(),
});

/** The open tickets Jev ranks closest to the groomed one, each with its score. */
export const Duplicates = z.object({
  candidates: z.array(z.object({ ticketKey: z.string(), confidence: z.number().min(0).max(1), why: z.string() })),
  /** Why Jev could not be asked, with no candidates; absent when the check ran. */
  unchecked: z.string().optional(),
});

/**
 * One open question, answerable where it is read: two to four options and what each means day to day, the option
 * recommended and why, and the `file:line` it rests on. A malformed one is invalid output, so it gets a corrective try.
 */
export const Question = z
  .object({
    ask: z.string().refine((ask) => ask.includes('?'), 'ask must contain a "?"'),
    options: z
      .array(z.object({ option: z.string(), means: z.string() }))
      .min(2)
      .max(4),
    recommend: z.string(),
    why: z.string(),
    cites: z.array(z.string().regex(/^\S+:\d+(-\d+)?$/, 'a cite is file:line or file:line-line')).min(1),
  })
  .superRefine((question, context) => {
    if (!question.options.some((each) => each.option === question.recommend)) {
      context.addIssue({ code: 'custom', path: ['recommend'], message: 'recommend must equal one option' });
    }
  });

/** What a planner could not settle from the ticket alone. */
export const Questions = z.object({ questions: z.array(Question) });

/**
 * Whether the ticket earns its place: kept, or canceled as not worth doing, each with how sure the check is; the open
 * tickets it should become one ticket with; and whether the repository already does what the ticket asks (`stale`).
 */
export const Worth = z.object({
  verdict: z.enum(['keep', 'cancel']),
  confidence: z.number().min(0).max(1),
  why: z.string(),
  merges: z.array(z.object({ ticketKey: z.string(), confidence: z.number().min(0).max(1), why: z.string() })),
  stale: z.boolean(),
  staleEvidence: z.string(),
});

export const Findings = z.object({ duplicates: Duplicates, questions: Questions, worth: Worth });

/**
 * The label groups a groomed ticket's labels come from: it carries exactly one type, exactly one platform and at most
 * one source. A builder's `labelGroups` names a repository's own; sail's are `SAIL_LABEL_GROUPS`.
 */
export const LabelGroups = z.object({
  type: z.array(z.string().min(1)).min(1),
  platform: z.array(z.string().min(1)).min(1),
  source: z.array(z.string().min(1)),
});

/** sail's own label groups, as its AGENTS.md lists them. */
export const SAIL_LABEL_GROUPS: z.infer<typeof LabelGroups> = {
  type: ['feature', 'bug', 'refactoring'],
  platform: ['core', 'cli', 'dashboard'],
  source: ['dogfooding', 'code-review', 'field-report', 'bug-finder'],
};

/** The labels a groomed ticket carries, one of each group: the workflow applies them only when each is its group's. */
export const LabelSet = z.object({
  type: z.string().min(1),
  platform: z.string().min(1),
  source: z.string().min(1).optional(),
});

/** Each label of `set` its group in `groups` doesn't hold, as `<label> is not a <group> label`. Empty when all are. */
export function strayLabels(set: z.infer<typeof LabelSet>, groups: z.infer<typeof LabelGroups>): string[] {
  const named = [
    ['type', set.type],
    ['platform', set.platform],
    ['source', set.source],
  ] as const;
  return named.flatMap(([group, label]) =>
    label === undefined || groups[group].includes(label) ? [] : [`${label} is not a ${group} label`],
  );
}

/** One ticket of a split: its own scope and the criteria that say it is done. */
export const Slice = z.object({
  title: z.string().min(1).max(120),
  description: z.string().min(1),
  acceptance: z.array(z.string().min(1)).min(1),
});

/** The closed set of things the judge may do to the ticket. */
export const Action = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('duplicate'), of: z.string() }),
  z.object({ kind: z.literal('related'), to: z.string() }),
  z.object({ kind: z.literal('blocks'), to: z.string() }),
  /** `to` must land before this ticket can start: written as `to`'s `blocks` relation, which the watcher waits on. */
  /**
   * `why` is what the comment says beside it: the overlap stage's reason, the files both tickets' plans change. The
   * judge's own carries none.
   */
  z.object({ kind: z.literal('blocked_by'), to: z.string(), why: z.string().optional() }),
  /**
   * The ticket is real work but not the factory's: it needs no code change, needs a measurement or a person's
   * walkthrough, or belongs in another repository. It is labelled `manual` and never planned.
   */
  z.object({ kind: z.literal('manual'), reason: z.string() }),
  z.object({ kind: z.literal('edit'), title: z.string().optional(), description: z.string().optional() }),
  z.object({ kind: z.literal('cancel'), reason: z.string() }),
  /**
   * Makes `into` the one ticket for the work of every ticket in `absorb`: its description becomes `description`, which
   * holds each absorbed ask, and each absorbed ticket is marked a duplicate of it, which cancels it. This ticket is
   * `into` or one of `absorb`.
   */
  z.object({ kind: z.literal('merge'), into: z.string(), absorb: z.array(z.string()), description: z.string() }),
  z.object({ kind: z.literal('labels'), set: LabelSet }),
  /**
   * The ticket is too large for one pull request: the workflow files each of `slices` as a ticket of its own, related
   * to this one and blocked by the slice before it, and this ticket, blocked by the last, ends `manual`.
   */
  z.object({ kind: z.literal('split'), reason: z.string(), slices: z.array(Slice) }),
]);

export const Decision = z.object({
  summary: z.string(),
  actions: z.array(Action),
  /**
   * The open questions the judge confirmed, which a person must answer before the ticket is planned: at most two, the
   * ones a person most needs to answer. The judge settles the rest as assumptions.
   */
  questions: z.array(Question).max(2),
  /**
   * The ticket route the judge names, only when the ticket-route stage's `route` is null and the ticket would be
   * planned: an entry of `ticket-routes.json`, with a one-sentence reason. Absent when Jev named it or none is needed.
   */
  route: z.object({ route: z.string(), reason: z.string() }).optional(),
});

/**
 * What the planner submits beside plan.md: the plan's structured part, and the open questions it could not settle, at
 * most two. A plan with questions is not attached: the ticket waits for a person's answers and is groomed again.
 */
export const Planned = PlanOutput.extend({ questions: z.array(Question).max(2) });

/**
 * The actions the workflow lets through, the ones it only reports, the questions it posts, the label the groomed ticket
 * ends with, and the plan act attaches: `groomed` for a ticket an action ended, `open-questions` while a person must
 * answer, `manual` for a ticket only a person can do or one a `split` handed on to its slices, `planned` once the plan is written, which puts the labels of its
 * ticket route on (`planned` and `factory`), and `routed` for a ticket whose ticket route needs no plan, which puts that
 * route's labels on (`chore`). `route` is the ticket route a `routed` or `planned` verdict took, who named it and why.
 */
export const Verdict = z.object({
  apply: z.array(Action),
  reported: z.array(z.string()),
  /** The open questions the comment posts: none once an action ended the ticket or ruled it manual. */
  questions: z.array(Question),
  outcome: z.enum(['groomed', 'manual', 'open-questions', 'planned', 'routed']),
  /** The plan's structured part when the outcome is `planned`, and null otherwise. */
  plan: PlanOutput.nullable(),
  /** The ticket route taken, by whom (`jev`, the judge `decide`, or the catch-all `default`), and Jev's answer for a clear yes. */
  route: z
    .object({
      route: z.string(),
      reason: z.string(),
      by: z.enum(['jev', 'decide', 'default']),
      yes: z.number().nullable(),
    })
    .optional(),
  /**
   * The open prerequisites a held plan waits on, each as `KEY` or `KEY (unreadable)`. A `groomed` verdict with `waitsOn` is a
   * held plan: the ticket was judged, but an open prerequisite holds its plan back.
   */
  waitsOn: z.array(z.string()).optional(),
});

/**
 * What the overlap stage found for a newly planned ticket: the open planned ticket it must wait on, or null, with the
 * paths both plans name and the reason as the comment words it; every ticket whose plan it compared; and why a ticket
 * was not compared or was passed over.
 */
export const Overlap = z.object({
  blockedBy: z.string().nullable(),
  why: z.string().nullable(),
  shared: z.array(z.string()),
  compared: z.array(z.object({ ticketKey: z.string(), attachedAt: z.string(), shared: z.array(z.string()) })),
  notes: z.array(z.string()),
});

export const Acted = z.object({
  applied: z.array(z.string()),
  reported: z.array(z.string()),
  failed: z.array(z.string()),
  comment: z.string(),
  unlabelled: z.boolean(),
  /** The labels put on: the outcome (`manual` included), or the labels of the ticket route a `routed` or `planned` ticket took. */
  labelled: z.array(z.string()),
  /** The attached plan's URL, or null when no plan was attached. */
  attached: z.string().nullable(),
  /** The tickets a `split` filed, in order: none otherwise. */
  filed: z.array(z.object({ ticketKey: z.string(), url: z.string(), title: z.string() })),
});

const Confidence = z.number().min(0).max(1);

/** The worth check's two numbers a `cancel` is let through at. */
const CancelBar = z.object({ cancel: Confidence, keep: Confidence }).strict();

/**
 * groom's numbers, `settings.json` beside its workflow. `cancel` and `reviewCancel` are the worth check's numbers that
 * let a `cancel` through: a `cancel` verdict at `cancel` or more, or a `keep` under `keep`, which is no case for keeping
 * it. A ticket a review filed carries no person's ask, so its bar (`reviewCancel`) is lower. The judge can ask for a
 * cancel but only these numbers, which the judge didn't measure, let it through.
 */
export const Settings = z
  .object({
    cancel: CancelBar,
    reviewCancel: CancelBar,
    /** The confidence the worth check must name another ticket at for a `merge` with it to pass. */
    mergeConfidence: Confidence,
    /**
     * The score Jev's ranking in the duplicates check must give that two tickets describe the same work for a
     * `duplicate` action, or a `merge` it alone names, to pass.
     */
    duplicateConfidence: Confidence,
    /** The most tickets one run merges into another. */
    maxAbsorbed: z.number().int().positive(),
    /**
     * The probability of yes at or above which Jev's answer says the rulings answer a question. Measured on ruled
     * tickets: 42 of 43 answered question-and-rulings pairs were at 0.6 or more, and 0 of 45 unanswered pairs were.
     */
    ruledYes: Confidence,
    /** How many tickets the duplicates check names: the ticket's measurement kept 30 of 32 true pairs at 1.8 candidates a run. */
    rankLimit: z.number().int().positive(),
    /** The lowest score the duplicates check names a ticket at, from the same measurement. */
    rankFloor: Confidence,
    /**
     * The probability of yes at or above which Jev's answer says a memory entry a run proposed names another project,
     * for the propose-memory stage: review's number.
     */
    leakYes: Confidence,
    /**
     * Asking Jev first in the worth and questions checks. Both checks always ask Jev (the jev-worth and jev-questions
     * stages), and the jev-settled stage records what Jev would have settled and whether each agent agreed. While
     * `settle` is false both agents still run and findings are their outputs, so Jev's answers cannot move a verdict.
     * With `settle` true, a check Jev settles runs no agent: Jev settles only a clear keep that is not stale
     * (`worth-keep` at least `keep`, `worth-stale` at most `stale`) and a clear "no question is open" (`questions-none`
     * at least `none`), never a cancel, a stale verdict or a merge. The thresholds are provisional: a person measures
     * them from the `jev-settled` records of live runs before setting `settle` to true.
     */
    jevFirst: z.object({ settle: z.boolean(), keep: Confidence, stale: Confidence, none: Confidence }).strict(),
  })
  .strict();

/** What the worth agent said, as the record keeps it: its verdict, its confidence and whether it called the ticket stale. */
export const WorthAgent = z.object({ verdict: z.enum(['keep', 'cancel']), confidence: z.number(), stale: z.boolean() });

/** What the questions agent said, as the record keeps it: how many questions it listed. */
export const QuestionsAgent = z.object({ questions: z.number() });

/**
 * What the jev-settled stage takes for each check: Jev's `JevFirst` and the agent's verdict, null when the agent did not
 * run because Jev settled the check. `questions` is null itself when the questions check did not run.
 */
export const SettledWorthInput = z.object({ jev: JevFirst, agent: WorthAgent.nullable() });
export const SettledQuestionsInput = z.object({ jev: JevFirst, agent: QuestionsAgent.nullable() });

/**
 * One check in the record: Jev's `JevFirst` fields, `settled` (Jev settled it and no agent ran), the `agent`'s verdict
 * or null, and `agreed`: whether the agent agreed with a Jev that would have settled it, null when Jev would not have,
 * was not asked, or no agent ran.
 */
const checked = <A extends z.ZodType>(agent: A) =>
  JevFirst.extend({ settled: z.boolean(), agent: agent.nullable(), agreed: z.boolean().nullable() });

/**
 * What a groom run records of asking Jev first: `settle` is the workflow's setting, `wouldSettle` how many checks Jev's
 * answers would have settled, `settled` how many it did (always 0 while the setting is off), `confirmed` how many
 * questions the judge confirmed, and each check, the questions one null when that check did not run.
 */
export const Settled = z.object({
  settle: z.boolean(),
  wouldSettle: z.number(),
  settled: z.number(),
  confirmed: z.number(),
  worth: checked(WorthAgent),
  questions: checked(QuestionsAgent).nullable(),
});
