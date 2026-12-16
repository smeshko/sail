// Groom's prerequisite rule for sail's own scripts, which can't import `src/`. It mirrors `openPrerequisites` and
// `waitingOnText` in src/ports/ticket-source.ts: a prerequisite is open unless its state is completed or canceled, and
// one with no state (unreadable) is open. Also the marker a held ticket's groom comment ends with, and how it is read.

/** The prerequisites that are not Done or Canceled, or that the source could not read (no state). */
export function openPrerequisites(ticket) {
  return (ticket.prerequisites ?? []).filter(
    (each) => each.state === undefined || (each.state.type !== 'completed' && each.state.type !== 'canceled'),
  );
}

/** Each open prerequisite as its ticket key, or `KEY (unreadable)` when it has no state. */
export function waitingOnText(open) {
  return open.map((each) => (each.state === undefined ? `${each.ticketKey} (unreadable)` : each.ticketKey));
}

/** The line a held ticket's groom comment carries: `<!-- sail:groom-waits K1 K2 -->`. */
export function waitsMarker(keys) {
  return `<!-- sail:groom-waits ${keys.map((key) => key.replace(/ \(unreadable\)$/, '')).join(' ')} -->`;
}

const GROOMED = /^sail run \S+ groomed this ticket\.$/;
const WAITS = /^<!-- sail:groom-waits ([^>]*?) -->$/;

/**
 * The keys the ticket's latest groom comment says it waits on, or null when that comment has no groom-waits marker or
 * no groom comment exists.
 */
export function heldByGroom(comments) {
  const lines = (comment) => comment.body.split('\n').map((line) => line.trim());
  const latest = [...comments].reverse().find((comment) => lines(comment).some((line) => GROOMED.test(line)));
  if (latest === undefined) return null;
  const found = lines(latest)
    .map((line) => WAITS.exec(line)?.[1])
    .find((keys) => keys !== undefined);
  return found === undefined ? null : found.split(/\s+/).filter((key) => key !== '');
}
