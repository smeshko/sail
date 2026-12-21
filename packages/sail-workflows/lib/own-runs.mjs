// The runs a step counts as its own: $RUN_ID, and the runs it was seeded from, read from the run headers. The first is
// the run directory above $STAGE_OUT, and each `fromRun` names a run directory beside it. A step that guards a side
// effect by the run that made it, such as a comment ending with the run's line, takes these runs' as its own: a seeded
// run reruns a stage whose call in the source may have failed after it had posted.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/**
 * $RUN_ID, then the run it was seeded from, then that run's, and so on: just $RUN_ID when no run directory is above
 * $STAGE_OUT. The walk stops at a header that is gone or unreadable, such as a source run `sail clean` moved, keeping
 * the `fromRun` that named it.
 */
export function ownRuns(env = process.env) {
  const runs = [env.RUN_ID];
  let dir = resolve(env.STAGE_OUT);
  while (!existsSync(join(dir, 'run.json'))) {
    const up = dirname(dir);
    if (up === dir) return runs;
    dir = up;
  }
  let header = join(dir, 'run.json');
  for (;;) {
    let fromRun;
    try {
      fromRun = JSON.parse(readFileSync(header, 'utf8')).fromRun;
    } catch {
      return runs;
    }
    if (typeof fromRun !== 'string' || fromRun === '' || runs.includes(fromRun)) return runs;
    runs.push(fromRun);
    header = join(dirname(dir), fromRun, 'run.json');
  }
}
