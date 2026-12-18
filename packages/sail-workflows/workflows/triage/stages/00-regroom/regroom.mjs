// Lists the unstarted tickets labelled `groomed` (`sail port ticket-source list --state unstarted --label groomed`) and
// reads each one that doesn't carry `groom`. A ticket whose latest groom comment holds the groom-waits marker is a held
// plan: with every prerequisite done it gets `groom` (added first), loses `groomed`, and is commented once; with one
// still open it counts as waiting. Prints `{ regroomed, waiting, skipped }`. A list that fails exits 1; a ticket that
// can't be read or changed is skipped, said on stderr.
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { heldByGroom, openPrerequisites } = await import(
  pathToFileURL(join(process.env.SAIL_PACKAGE, 'lib', 'prerequisites.mjs')).href
);

/** Runs `sail port …`: its stdout, or an error naming the failed call. */
function port(args) {
  const result = spawnSync('sail', ['port', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0)
    throw new Error(
      `sail port ${args.join(' ')}: ${(result.stderr || result.error?.message || `exit ${result.status ?? result.signal}`).trim()}`,
    );
  return result.stdout;
}
const json = (args) => JSON.parse(port(args).trim().split('\n').at(-1));

const { renamedLabels } = await import(pathToFileURL(join(process.env.SAIL_PACKAGE, 'lib', 'repository.mjs')).href);
const renamed = renamedLabels();
const GROOM = renamed.groom ?? 'groom';
const GROOMED = renamed.groomed ?? 'groomed';

const regroomed = [];
const waiting = [];
const skipped = [];
try {
  const listed = json(['ticket-source', 'list', '--state', 'unstarted', '--label', GROOMED]);
  for (const { ticketKey, labels } of listed) {
    if ((labels ?? []).includes(GROOM)) continue;
    try {
      const ticket = json(['ticket-source', 'get', ticketKey]);
      const held = heldByGroom(ticket.comments ?? []);
      if (held === null) continue;
      if (openPrerequisites(ticket).length > 0) {
        waiting.push(ticketKey);
        continue;
      }
      port(['ticket-source', 'add-label', ticketKey, GROOM]);
      port(['ticket-source', 'remove-label', ticketKey, GROOMED]);
      const body = `The tickets it waited on (${held.join(', ')}) are done: sail run ${process.env.RUN_ID} put \`${GROOM}\` back, so groom plans it now.\n`;
      const result = spawnSync('sail', ['port', 'ticket-source', 'comment', ticketKey], {
        encoding: 'utf8',
        input: body,
      });
      if (result.status !== 0) throw new Error((result.stderr || `exit ${result.status}`).trim());
      regroomed.push(ticketKey);
    } catch (error) {
      process.stderr.write(`skipping ticket ${ticketKey}: ${error.message}\n`);
      skipped.push(ticketKey);
    }
  }
  console.log(JSON.stringify({ regroomed, waiting, skipped }));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}
