// A likely cause of the bug a hotfix ticket reports: what the scout names and the build works from.
import { z } from 'sail';

export const Cause = z.object({
  /** What is wrong, in a sentence. */
  what: z.string().min(1).max(400),
  /** Where it is, as `file:line`. */
  where: z.string().min(1).max(200),
  /** What shows it: the code, a test run or a log line the scout read. */
  evidence: z.string().min(1).max(800),
});
