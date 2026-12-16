// Lists the open tickets (unstarted and started), counts those labelled `bug-finder`, writes `open-tickets.md` into
// $STAGE_OUT, every ticket's key and its title wrapped as untrusted input, and prints the OpenTickets.
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { openTickets, wrapAll } = await import(
  pathToFileURL(join(dirname(process.env.SAIL_CONFIG), 'lib', 'duplicates.mjs')).href
);

const LABEL = 'bug-finder';
const open = openTickets();
const own = open.filter((ticket) => (ticket.labels ?? []).includes(LABEL)).length;
const titles = wrapAll(open.map((ticket) => ({ text: ticket.title, source: `ticket ${ticket.ticketKey}, title` })));
const lines = [
  '# Open tickets',
  '',
  ...(open.length === 0 ? ['(none)'] : open.map((ticket, index) => `- ${ticket.ticketKey}: ${titles[index]}`)),
  '',
];
writeFileSync(join(process.env.STAGE_OUT, 'open-tickets.md'), lines.join('\n'));
console.log(JSON.stringify({ own, total: open.length }));
