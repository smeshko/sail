// Reads the ticket in $INPUT_TICKET and prints the TicketRouted: one request to Jev with a noul per criterion of
// ticket-routes.json. Jev unreachable, or an answer missing, is not an error: `asked` is false with a note and `route`
// null, and the judge names the ticket route. A malformed criteria file fails the step.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const sailDir = dirname(process.env.SAIL_CONFIG);
const libDir = join(sailDir, 'lib');
const lib = await import(pathToFileURL(join(libDir, 'ticket-routes.mjs')).href);
const jev = await import(pathToFileURL(join(libDir, 'jev-check.mjs')).href);

const ticket = JSON.parse(readFileSync(process.env.INPUT_TICKET, 'utf8'));
let routes;
try {
  routes = lib.readRoutes(sailDir);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
const out = {
  asked: false,
  note: '',
  yes: lib.ROUTE_YES,
  no: lib.ROUTE_NO,
  routes: routes.map((entry) => ({
    route: entry.route,
    labels: entry.labels,
    plan: entry.plan,
    criterion: entry.criterion ?? null,
  })),
  answers: [],
  route: null,
};
const request = lib.routeRequest(ticket, routes);
const result = jev.askNouls(request.questions, request.state, process.env.STAGE_OUT);
if (!result.asked) {
  out.note = result.note;
} else {
  out.answers = jev.yesses(result.answers, request.ids);
  if (out.answers.length < request.ids.length) {
    out.note = `Jev left ${request.ids.filter((id) => !out.answers.some((a) => a.id === id)).join(', ')} unanswered`;
  } else {
    out.asked = true;
    out.route = lib.pickRoute(routes, out.answers);
    if (!out.route) out.note = "Jev's answers are not clear";
  }
}
console.log(JSON.stringify(out));
