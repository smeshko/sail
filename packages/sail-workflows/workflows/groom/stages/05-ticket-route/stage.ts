// ticket-route: asks Jev, before decide runs, which ticket route the ticket takes: one noul per criterion of
// `ticket-routes.json`, in order. Its output says Jev's ticket route, or null when Jev's answers aren't clear or it
// couldn't be asked, and carries the criteria so the judge reads them from the same place.
import { file, script } from 'sail';
import { TicketRouted } from '../../schemas';

export const ticketRoute = script('ticket-route', {
  run: './run.sh',
  ports: ['jev'],
  consumes: { ticket: file('ticket.json') },
  output: TicketRouted,
  exitCodes: { passed: [0], failed: [] },
});
