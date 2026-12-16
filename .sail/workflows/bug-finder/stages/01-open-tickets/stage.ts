// open-tickets: how many open tickets the bug finder filed (`own`, labelled `bug-finder`, unstarted or started), how
// many tickets are open in all, and `open-tickets.md`, each open ticket's key and title for the agents to judge "no
// open ticket covers it" against.
import { script, z } from 'sail';

export const OpenTickets = z.object({ own: z.number().int(), total: z.number().int() });

export const openTickets = script('open-tickets', {
  run: './run.sh',
  // The stage asks no Jev, but `lib/duplicates.mjs`, which lists the tickets, also holds a Jev call.
  ports: ['ticket-source', 'jev'],
  produces: { 'open-tickets.md': 'file' },
  output: OpenTickets,
  exitCodes: { passed: [0], failed: [] },
});
