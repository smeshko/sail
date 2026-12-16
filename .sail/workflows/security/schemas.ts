// The security workflow's contracts: a cookbook class, what the pick of areas returns.
import { z } from 'sail';

/** One class of the cookbook: what to look for, and how a finding of it is mended. */
export const VulnerabilityClass = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  find: z.string().min(1),
  fix: z.string().min(1),
});

/** The classes of the cookbook, every area of the code, and the areas this run checks. */
export const Picked = z.object({
  areas: z.array(z.string()),
  known: z.array(z.string()),
  classes: z.array(VulnerabilityClass),
});

/** A finding a check reports, before anything confirms it. */
export const Candidate = z.object({
  title: z.string().max(120),
  /** Relative to the workspace's root. */
  file: z.string().min(1),
  line: z.number().int().min(1),
  description: z.string(),
  /** How the problem is reached: the input, command or code path that triggers it. */
  trigger: z.string().min(1),
  fix: z.string(),
  severity: z.enum(['high', 'medium', 'low']),
});

/** What one class's check returns: its candidates, and the areas it read. */
export const Checked = z.object({
  candidates: z.array(Candidate).max(5),
  checked: z.array(z.string()),
});

/** The second agent's answer on one candidate. */
export const Confirmation = z.object({
  confirmed: z.boolean(),
  reason: z.string(),
});

/** A candidate the confirmer confirmed: what is filed. */
export const Finding = Candidate.extend({
  classId: z.string().min(1),
  /** The confirmer's reason. */
  reason: z.string(),
});

/** What filing the findings did: the shape of `Filed` in the shared `file-follow-ups` stage. */
export const FiledFindings = z.object({
  filed: z.array(z.object({ title: z.string(), ticketKey: z.string(), url: z.string() })),
  /** Findings that duplicate an open ticket or an earlier finding of the batch. */
  skipped: z.array(z.object({ title: z.string(), duplicateOf: z.string(), confidence: z.number() })),
  /** The findings past the cap: not filed, found again when the rotation returns. */
  noted: z.array(z.object({ title: z.string() })),
  failed: z.array(z.object({ title: z.string(), error: z.string() })),
  /** Why the duplicate check couldn't run, so every finding was filed unchecked. Null when it ran. */
  unchecked: z.string().nullable(),
});
