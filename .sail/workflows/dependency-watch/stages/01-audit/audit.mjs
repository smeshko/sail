// Reads the advisories and the lockfile, drops the advisories a ticket names, prints the Audit.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { readAudit, ticketedAdvisories, fixesOf } = await import(
  pathToFileURL(join(dirname(process.env.SAIL_CONFIG), 'workflows', 'dependency-watch', 'advisories.mjs')).href
);

const recorded = process.env.DEPENDENCY_WATCH_RECORDED;
let stdout;
let lock;
if (recorded) {
  stdout = readFileSync(join(recorded, 'audit.json'), 'utf8');
  lock = readFileSync(join(recorded, 'lock.jsonc'), 'utf8');
} else {
  stdout =
    spawnSync(process.execPath, ['audit', '--json'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).stdout ?? '';
  lock = readFileSync('bun.lock', 'utf8');
}

const print = (audit) => console.log(JSON.stringify(audit));
const read = readAudit(stdout);
if (!read.reached) {
  print({ reached: false, error: read.error, advisories: 0, ticketed: [], fixes: [], reported: [] });
  process.exit(0);
}

/** Every ticket of the four state types: a canceled one counts, so a declined bump is not filed again. */
function allTickets() {
  const tickets = [];
  for (const state of ['unstarted', 'started', 'completed', 'canceled']) {
    const result = spawnSync('sail', ['port', 'ticket-source', 'list', '--state', state], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
    if (result.status !== 0)
      throw new Error(
        `sail port ticket-source list --state ${state}: ${(result.stderr || result.error?.message || `exit ${result.status}`).trim()}`,
      );
    tickets.push(...JSON.parse(result.stdout.trim().split('\n').at(-1)));
  }
  return tickets;
}

const named = new Set(ticketedAdvisories(read.advisories, allTickets()));
const ticketed = [...new Set([...named].map((advisory) => advisory.id))];
const fresh = read.advisories.filter((advisory) => !named.has(advisory));
print({
  reached: true,
  error: null,
  advisories: read.advisories.length,
  ticketed,
  fixes: fixesOf(fresh, lock),
  reported: read.advisories,
});
