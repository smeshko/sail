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
