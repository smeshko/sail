// record-coverage: writes the coverage record, `.sail-runs/security-coverage.json`, with the areas this run covered
// (record.mjs). The record is never a reason to fail a run: a write that fails is said on stderr and passes.
import { script, value, z } from 'sail';

export const recordCoverage = script('record-coverage', {
  run: './run.sh',
  consumes: { areas: value(z.array(z.string())), known: value(z.array(z.string())) },
  output: z.object({ recorded: z.boolean(), path: z.string().nullable() }),
  exitCodes: { passed: [0], failed: [] },
});
