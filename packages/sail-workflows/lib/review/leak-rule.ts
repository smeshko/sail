// The conventions rule a review's leak check holds committed text to: which tracker's keys it may name. Its own module so
// a unit test reaches it without importing the review body, which runs only from the package copy a run loads.
/** The rule for `tracker`, sail's `ADW` by default; `null` when the repository names no tracker. */
export function leakRule(tracker: string | null): string {
  if (tracker === null) return 'Committed text names no other project.';
  return tracker === 'ADW'
    ? 'Committed text names only sail and its ADW-<n> issues.'
    : `Committed text names only this repository's own ${tracker}-<n> tickets.`;
}
