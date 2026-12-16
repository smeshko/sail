// Lists the tickets again and drops any fix whose advisories are now all ticketed (a later try of this step after a
// crash files nothing twice), picks the tickets (one per group, a family or a set of families tried together, whose
// update clears a reachable fix, one per reachable direct package), and files at most MAX_FILED. A ticket that can't be
// created goes under `failed`: its advisory has no ticket, so the next run tries again. Prints the Filed.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { ticketedAdvisories, ticketOf, evidenceLine } = await import(
  pathToFileURL(join(dirname(process.env.SAIL_CONFIG), 'workflows', 'dependency-watch', 'advisories.mjs')).href
);

const { subjects, groupTicketOf } = await import(
  pathToFileURL(join(dirname(process.env.SAIL_CONFIG), 'workflows', 'dependency-watch', 'updates.mjs')).href
);

/** The most tickets one run files. */
const MAX_FILED = 2;

const read = (name) => JSON.parse(readFileSync(process.env[name], 'utf8'));
const { fixes } = read('INPUT_FIXES');
const { judgments } = read('INPUT_REACH');
const { groups } = read('INPUT_TRIAL');

function port(args) {
  const result = spawnSync('sail', ['port', ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status === 0) return { answer: JSON.parse(result.stdout.trim().split('\n').at(-1)) };
  return { error: (result.stderr || result.error?.message || `exit ${result.status}`).trim() };
}

const tickets = [];
for (const state of ['unstarted', 'started', 'completed', 'canceled']) {
  const listed = port(['ticket-source', 'list', '--state', state]);
  if (listed.error !== undefined) throw new Error(`sail port ticket-source list --state ${state}: ${listed.error}`);
  tickets.push(...listed.answer);
}
const named = new Set(
  ticketedAdvisories(
    fixes.flatMap((fix) => fix.advisories),
    tickets,
  ),
);
const open = fixes.filter((fix) => !fix.advisories.every((advisory) => named.has(advisory)));

const { file, waiting, unreachable, unjudged } = subjects(open, judgments, groups, MAX_FILED);
const filed = [];
const failed = [];
for (const subject of file) {
  const name =
    subject.kind === 'package' ? subject.fix.package : subject.group.dependencies.map((each) => each.name).join(', ');
  let ticket;
  if (subject.kind === 'package') {
    const evidence = subject.fix.advisories
      .map((advisory) => {
        const judgment = judgments.find((j) => j.package === subject.fix.package && j.advisory === advisory.id);
        return evidenceLine(advisory, judgment);
      })
      .join('\n');
    ticket = ticketOf(subject.fix, evidence, process.env.RUN_ID);
  } else ticket = groupTicketOf(subject.group, subject.fixes, judgments, process.env.RUN_ID);
  const bodyFile = join(process.env.TMPDIR, `${name.replace(/[^\w.-]/g, '_')}.md`);
  writeFileSync(bodyFile, ticket.description);
  const created = port([
    'ticket-source',
    'create',
    '--title',
    ticket.title,
    ...ticket.labels.flatMap((label) => ['--label', label]),
    '--body-file',
    bodyFile,
  ]);
  if (created.error !== undefined) failed.push({ package: name, error: created.error });
  else filed.push({ package: name, ticketKey: created.answer.ticketKey, url: created.answer.url });
}

const names = (list) => list.map((fix) => fix.package);
console.log(
  JSON.stringify({
    filed,
    waiting: names(waiting),
    unreachable: names(unreachable),
    unjudged: names(unjudged),
    failed,
  }),
);
