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
