// The built-in `scheduled` intake's body: a tick names a scheduled workflow and the time it fell due, so there is
// nothing to fetch and nothing to claim. It leaves `tick.json` in the call directory, with the title the dashboard
// reads, and returns the input, unvalidated: the engine checks it against `TickInput`.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IntakeContext } from '../index';

/** Runs the `scheduled` intake once. A source that is no tick is a bug in the caller. */
export async function scheduledIntake(context: IntakeContext): Promise<unknown> {
  const { source } = context;
  if (source.kind !== 'tick') throw new Error('the scheduled intake reads a tick');
  const { workflow, dueAt } = source;
  const title = `${workflow} tick ${dueAt}`;
  writeFileSync(join(context.out, 'tick.json'), `${JSON.stringify({ workflow, dueAt, title }, null, 2)}\n`);
  return { workflow, dueAt };
}
