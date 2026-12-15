// One ticket of one repository as the ticket view shows it: every run of the ticket oldest first, the sums of their cost
// and time, and where the ticket stands. It reads only the list model the index stream feeds, so it opens no run and
// names no workflow.
import { type ListRepo, type ListRun, workflowOf } from './index-model';

/** Where a ticket stands: merged, or the latest run's workflow, status and stop reason, with its message. */
export type TicketStanding =
  | { merged: true }
  | { workflow: string; status: string; stopReason?: string; message?: string };

/** The ticket view's model. */
export interface TicketTrail {
  repo: string;
  ticketKey: string;
  /** The first title any run of the ticket has. */
  title?: string;
  /** The ticket's runs, oldest first. */
  runs: ListRun[];
  costUsd: number;
  durationMs: number;
  standing: TicketStanding;
}

/** The id a ticket view is named by: `<repo>/<ticket key>`. */
export const ticketId = (repo: string, ticketKey: string): string => `${repo}/${ticketKey}`;

/** The repository and ticket key `id` names, split at its last `/`; undefined when it has no `/`. */
export function parseTicketId(id: string): { repo: string; ticketKey: string } | undefined {
  const at = id.lastIndexOf('/');
  return at < 1 || at === id.length - 1 ? undefined : { repo: id.slice(0, at), ticketKey: id.slice(at + 1) };
}

/** `runs` oldest first: by `startedAt`, then by id. A run with no start time comes last. */
function oldestFirst(runs: readonly ListRun[]): ListRun[] {
  return [...runs].sort((a, b) => {
    if (a.startedAt !== b.startedAt) {
      if (a.startedAt === undefined) return 1;
      if (b.startedAt === undefined) return -1;
      return a.startedAt < b.startedAt ? -1 : 1;
    }
    return a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0;
  });
}

/** The ticket `id` names in its repository, or undefined when the repository isn't listed or has no run of it. */
export function ticketTrail(repos: readonly ListRepo[], id: string): TicketTrail | undefined {
  const parsed = parseTicketId(id);
  if (parsed === undefined) return undefined;
  const repo = repos.find((each) => each.name === parsed.repo);
  const runs = oldestFirst((repo?.runs ?? []).filter((run) => run.ofTicket === parsed.ticketKey));
  const latest = runs.at(-1);
  if (repo === undefined || latest === undefined) return undefined;
  const standing: TicketStanding = runs.some((run) => run.merged === true)
    ? { merged: true }
    : {
        workflow: workflowOf(latest),
        status: latest.status,
        ...(latest.stopReason === undefined ? {} : { stopReason: latest.stopReason }),
        ...(latest.message === undefined ? {} : { message: latest.message }),
      };
  const title = runs.find((run) => run.title !== undefined)?.title;
  return {
    repo: repo.name,
    ticketKey: parsed.ticketKey,
    ...(title === undefined ? {} : { title }),
    runs,
    costUsd: runs.reduce((sum, run) => sum + (run.costUsd ?? 0), 0),
    durationMs: runs.reduce((sum, run) => sum + (run.durationMs ?? 0), 0),
    standing,
  };
}
