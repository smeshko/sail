// dependency-watch's contracts: an advisory `bun audit` reported, the fix grouping a package's advisories, and what its
// audit stage returns.
import { untrusted, z } from 'sail';

export const Advisory = z.object({
  package: z.string(),
  /** The `GHSA-…` id from its url, else the url. */
  id: z.string(),
  url: z.string(),
  /** Written by the advisory's author. */
  title: untrusted(),
  severity: z.string(),
  /** The advisory's `vulnerable_versions` range. */
  range: z.string(),
});

/** One package's bump: the advisories no ticket names, the pinned versions they cover and the version that clears them. */
export const Fix = z.object({
  package: z.string(),
  direct: z.boolean(),
  from: z.array(z.string()),
  /** The direct dependencies whose graph brings a vulnerable version in, empty for a direct package. */
  via: z.array(z.string()),
  /** The highest upper bound of the advisories' ranges, null when a range has none. */
  to: z.string().nullable(),
  severity: z.string(),
  advisories: z.array(Advisory),
});

export const Fixes = z.object({ fixes: z.array(Fix) });

export const Audit = z.object({
  /** False when the advisory feed answered something that is no advisory report. */
  reached: z.boolean(),
  error: z.string().nullable(),
  /** How many advisories the audit reported. */
  advisories: z.number().int(),
  /** The advisory ids a ticket already names. */
  ticketed: z.array(z.string()),
  fixes: z.array(Fix),
});

/** The reach stage's answer: one judgment per advisory, with the paths that show it. */
export const Reach = z.object({
  judgments: z.array(
    z.object({
      package: z.string(),
      /** The advisory's id, as the fix lists it. */
      advisory: z.string(),
      reachable: z.boolean(),
      /** The agent followed the code from sail's own to the flaw, or showed that no path exists. */
      traced: z.boolean(),
      /** The flaw needs a platform other than macOS and Linux, the only ones sail runs on. */
      platform: z.boolean(),
      evidence: z.string().min(1),
    }),
  ),
});

/** What the file-fixes stage did: the tickets it filed and the fixes it left out, each by package. */
export const Filed = z.object({
  filed: z.array(z.object({ package: z.string(), ticketKey: z.string(), url: z.string() })),
  /** Reachable fixes past the cap: the next run files them. */
  waiting: z.array(z.string()),
  unreachable: z.array(z.string()),
  /** Fixes with an advisory the agent left out. */
  unjudged: z.array(z.string()),
  failed: z.array(z.object({ package: z.string(), error: z.string() })),
});

/** dependency-watch's numbers, `settings.json` beside its workflow. */
export const Settings = z
  .object({
    /** The most fixes one run hands reach, worst first. */
    maxJudged: z.number().int().min(1),
    /** How many days an unreachable verdict is remembered. */
    verdictDays: z.number().min(1),
  })
  .strict();

/** What the select stage chose: the fixes to judge, the packages left out and why the verdicts file stood as it did. */
export const Selected = z.object({
  fixes: z.array(Fix),
  /** Fixes whose every advisory has a fresh unreachable verdict. */
  remembered: z.array(z.string()),
  /** Fixes past `maxJudged`: a later run judges them. */
  deferred: z.array(z.string()),
  verdicts: z.enum(['read', 'missing', 'unreadable']),
  error: z.string().nullable(),
});

/** What the remember stage did with the verdicts file. */
export const Remembered = z.object({
  /** The packages this run recorded as unreachable. */
  remembered: z.array(z.string()),
  /** False when the file could not be written: the run goes on, and the next one judges again. */
  written: z.boolean(),
  error: z.string().nullable(),
});
