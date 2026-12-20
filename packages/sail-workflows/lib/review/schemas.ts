// review's contracts, shared by its stages and the workflow: what a reviewer finds, what the judge decides, and how
// each fix round went.
import { z } from 'sail';
import { FollowUp } from '../../stages/file-follow-ups/stage';
import { Validation } from '../../stages/validate/stage';

export const Severity = z.enum(['high', 'medium', 'low']);

/** One thing a reviewer found, before the workflow numbers it. */
export const Finding = z.object({
  severity: Severity,
  file: z.string(),
  title: z.string(),
  detail: z.string(),
  /** What it is about: the change (the default), or the pull request's description, which a fix rewrites instead of committing. */
  about: z.enum(['change', 'description']).optional(),
});

/** The lenses of the package's own reviewers, one stage each. */
export const LENSES = ['requirements', 'architecture', 'bugs', 'tests', 'conventions'] as const;

/** A reviewer's lens: one of `LENSES`, or the name a repository gives its own reviewer, in lower case with dashes. */
export const Lens = z.string().regex(/^[a-z][a-z0-9-]*$/);

/** What found a finding other than a reviewer. */
export const SOURCES = ['validate', 'leak-check', 'demonstrate', 'criteria', 'check-fix', 'checks', 'person'] as const;

/**
 * What found it: validation, the leak check, a criterion the judge raised from the demonstration (`D<n>`), one reviewer
 * by its lens, check-fix reviewing the fixes, the checks, failing at merge, or a person's comment on the pull request,
 * which the respond workflow answers.
 */
export const Source = z.union([z.enum(SOURCES), Lens]);

/**
 * A finding the workflow numbered: `V1` from validation, `L<n>` from the leak check (one per tracker-key prefix, denylist term or Jev line it found),
 * `D<n>` a criterion the demonstration didn't show, raised by the judge, `K<n>` a criterion of a criteria file the judge failed,
 * `R<n>` from a reviewer, `F<round>-<n>` from check-fix, `C<pass>-<n>` from a check that failed at merge, and `P<n>`
 * from a person's comment.
 */
export const NumberedFinding = Finding.extend({ id: z.string(), source: Source });

export const Findings = z.object({ findings: z.array(NumberedFinding) });

/** What the demonstrate stage saw: each requirement it could show, shown or not, with what showed it. */
export const Demonstrated = z.object({
  criteria: z.array(
    z.object({
      criterion: z.string(),
      shown: z.boolean(),
      /** What was observed: the output line, the event and its field, the element's text, quoted. */
      evidence: z.string(),
    }),
  ),
  /** Why nothing could be shown, when nothing a user runs changes: a refactor, types, docs. Null otherwise. */
  skipped: z.string().nullable(),
  /** The commands run and what they printed, cut to what shows the criteria. */
  transcript: z.string().max(4000),
});

/**
 * One thing a reviewer checked, and how: the record that tells a review from a skim. `holds` when it checked out,
 * `finding` when a finding came of it, `unchecked` when the reviewer couldn't check it, with why.
 */
export const Checked = z.object({
  what: z.string(),
  how: z.string(),
  status: z.enum(['holds', 'finding', 'unchecked']),
});

/** Something below medium a reviewer names for the report. Nobody judges or fixes it. */
export const Nit = z.object({ file: z.string(), title: z.string(), detail: z.string() });

export const Reviewed = z.object({
  summary: z.string(),
  /** Everything the lens's checklist asked of this change, each checked or said why not. */
  coverage: z.array(Checked).min(1),
  findings: z.array(Finding),
  /** Up to three things below medium the reviewer names for the report, which lists them and nobody acts on. */
  nits: z.array(Nit).max(3).optional(),
});

/** What the judge read beside the findings: how each check went as a whole. */
export const Evidence = z.object({
  validation: Validation,
  demonstration: Demonstrated,
  reviews: z.array(z.object({ lens: Lens, summary: z.string(), coverage: z.array(Checked) })),
});

/** One criterion of a criteria file that applies to a pull request: the judge answers it by `id`. */
export const Criterion = z.object({
  id: z.string(),
  rule: z.string(),
  evidence: z.string(),
  /** The criteria file's path. */
  file: z.string(),
  always: z.boolean(),
});

/** What the criteria stage picked: the paths changed, the criteria files that apply and their criteria. */
export const PickedCriteria = z.object({
  changed: z.number().int(),
  files: z.array(z.string()),
  criteria: z.array(Criterion),
});

export const Verdict = z.enum(['fix', 'ticket', 'drop']);

/** Jev's provisional decisions and everything still needing the judge. */
export const Triaged = z.object({
  /** Whether Jev answered this review's request. */
  asked: z.boolean(),
  /** Why Jev was not reached, or what it decided. */
  note: z.string(),
  /** Provisional clear-support, clear-no and verdict-confidence thresholds. */
  thresholds: z.object({ supported: z.number(), unsupported: z.number(), verdict: z.number() }),
  /** Complete supported-and-verdict answers, including merge-stopping findings. */
  answers: z.array(z.object({ id: z.string(), supported: z.number(), verdict: Verdict, confidence: z.number() })),
  /** Clear decisions the judge may overrule. */
  decided: z.array(z.object({ finding: z.string(), verdict: z.enum(['fix', 'drop']), rationale: z.string() })),
  /** Finding ids the judge must decide, in findings order. */
  judge: z.array(z.string()),
});

export const Judgement = z.object({
  /** The pull request's state in a paragraph: what holds, and what doesn't. */
  summary: z.string(),
  /** The reviews too thin to trust: a lens whose coverage leaves out what the change needed checked. */
  thin: z.array(z.object({ lens: Lens, why: z.string() })),
  /**
   * The acceptance criteria the demonstration didn't show that no test asserts, each with the test that would show it.
   * The workflow numbers each `D<n>` and sends it to fix.
   */
  raised: z.array(z.object({ criterion: z.string(), test: z.string() })).optional(),
  /** The picked criteria's answers, one per id: `pass`, or `fail` which the workflow numbers `K<n>` and sends to fix. */
  criteria: z.array(z.object({ id: z.string(), verdict: z.enum(['pass', 'fail']), evidence: z.string() })).optional(),
  decisions: z.array(
    z.object({
      finding: z.string(),
      verdict: Verdict,
      rationale: z.string(),
      /** The ticket to file, for a `ticket`. Null otherwise. */
      ticket: FollowUp.omit({ fromReview: true }).nullable(),
    }),
  ),
});

export const Fixed = z.object({
  fixes: z.array(
    z.object({
      finding: z.string(),
      /** The fix's commit, or null when this pass made none for it. */
      commit: z.string().nullable(),
      note: z.string(),
    }),
  ),
  /** The pull request's whole description, corrected, when a finding about it was fixed. Null otherwise. */
  body: z.string().nullable(),
});

export const FixChecked = z.object({
  /** Each finding the fixes target, resolved or not. */
  items: z.array(z.object({ finding: z.string(), resolved: z.boolean(), detail: z.string() })),
  /** Problems the fixes themselves introduced. */
  findings: z.array(Finding),
});

/**
 * What jev-fix asked Jev: whether it could, why not when it couldn't, the clear-yes threshold, each finding's
 * probability of yes. It is check-fix's hint; check-fix runs whatever the answers.
 */
export const FixAsked = z.object({
  asked: z.boolean(),
  note: z.string(),
  threshold: z.number(),
  answers: z.array(z.object({ id: z.string(), yes: z.number() })),
});

/** Why the last fix pass didn't stand: what is still open, what the fixes broke, and a failed validation. */
export const FixFeedback = z.object({
  open: z.array(z.object({ finding: z.string(), detail: z.string() })),
  fresh: z.array(NumberedFinding),
  validation: Validation.nullable(),
});

/** The three scores of a set replay: expected agreement and pass rate as fractions, and the dollars one review run costs. */
export const Scores = z.object({
  agreement: z.number().min(0).max(1),
  passRate: z.number().min(0).max(1),
  costPerRun: z.number().min(0),
});

/** What the replay-changes stage found: the changed review prompts and settings files a replay scores. */
export const ReplayChanges = z.object({ paths: z.array(z.string()) });

/**
 * What the set-replay stage found: the paths that started it and, when clean, the scores under the base definition and under
 * the changed one with the names that dropped; otherwise why there is no clean replay.
 */
export const Replayed = z.object({
  paths: z.array(z.string()),
  clean: z.boolean(),
  reason: z.string().nullable(),
  base: Scores.nullable(),
  changed: Scores.nullable(),
  dropped: z.array(z.string()),
  costMarginPercent: z.number(),
  capUsd: z.number(),
  spentUsd: z.number().nullable(),
});

/** Everything the review did, for its pull request comment. */
export const ReviewRecord = z.object({
  /** The Jev checks whose port call failed, each with the port's reason: the report names them. */
  jevIncomplete: z.array(z.object({ stage: z.string(), note: z.string() })).optional(),
  findings: z.array(NumberedFinding),
  judgement: Judgement.nullable(),
  rounds: z.array(z.object({ round: z.number().int(), fixed: Fixed, checked: FixChecked, validated: z.boolean() })),
  /** True when every fix held and validation passed. */
  resolved: z.boolean(),
  /** The reviews the judge found too thin to trust: each stops the merge. */
  thin: Judgement.shape.thin,
  open: z.array(z.object({ finding: z.string(), detail: z.string() })),
  /** Each criterion the criteria stage picked, with the judge's verdict and evidence. */
  criteria: z
    .array(
      z.object({
        id: z.string(),
        file: z.string(),
        rule: z.string(),
        verdict: z.enum(['pass', 'fail']),
        evidence: z.string(),
      }),
    )
    .optional(),
  /** The replay of a changed review prompt or settings file: its scores, or why there is none. The report shows it; no route reads it. */
  replay: Replayed.optional(),
  /** What the reviewers named below medium, three at most each: listed in the report, neither judged nor fixed. */
  nits: z.array(Nit.extend({ lens: Lens })),
});

const Confidence = z.number().min(0).max(1);

/**
 * What a leak check finds, as the review reads it: every hit, and the groups the review makes one finding of each.
 * The leak check itself is the repository's, passed to review() as an option.
 */
export const Leaks = z.object({
  hits: z.array(
    z.object({
      file: z.string(),
      line: z.number().int(),
      match: z.string(),
      kind: z.enum(['key', 'denylist', 'jev']),
      yes: z.number().optional(),
    }),
  ),
  /** One group per tracker-key prefix, per denylist term and per Jev hit, in order of its first hit. A denylist group names no term. */
  groups: z.array(
    z.object({
      kind: z.enum(['key', 'denylist', 'jev']),
      prefix: z.string().optional(),
      count: z.number().int(),
      files: z.number().int(),
      examples: z.array(z.object({ file: z.string(), line: z.number().int(), match: z.string().optional() })).max(5),
      yes: z.number().optional(),
    }),
  ),
  /** Where the denylist was read from, or null when there is none and only tracker keys were scanned for. */
  denylist: z.string().nullable(),
  jev: z.object({
    asked: z.boolean(),
    failed: z.boolean(),
    note: z.string(),
    threshold: z.number(),
    lines: z.number(),
  }),
});

/** review's numbers, `settings.json` beside its workflow. */
export const Settings = z
  .object({
    /** The probability of yes at or above which Jev's answer that a fix resolved a finding is clear. Measured as factory's. */
    clearYes: Confidence,
    /** Provisional until ADW-416 calibrates it: the support at or over which Jev's triage of a finding is clear. */
    triageYes: Confidence,
    /** Provisional until ADW-416 calibrates it: a finding Jev supports at or under this is unsupported through it. */
    triageNo: Confidence,
    /** Provisional until ADW-416 calibrates it: the confidence of Jev's verdict at or over which it is taken. */
    triageChoice: Confidence,
    /**
     * The probability of yes at or above which a Jev leak-check hit goes to the judge. Measured on 160 synthetic leak
     * lines in real requests: it catches 147 at 0.8, 154 at 0.65 and 158 at 0.5, flagging 1, 1 and 7 of 4,391 real
     * lines, and no real line of 5,952 scored over 0.63.
     */
    leakYes: Confidence,
  })
  .strict();
