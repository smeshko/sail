// The asks stage's rules, apart from its port call so a test can drive them: which comments are sail's, where the last
// reply left off, and how each ask becomes a finding.

/** The marker a reply carries, with the time of the newest ask it answered. */
export const MARKER = /<!-- sail:respond through=(\S+) -->/;

/** Whether sail wrote `body`: it carries one of sail's markers, or opens with a `## sail` heading. */
export function fromSail(body) {
  return body.includes('<!-- sail:') || /^## sail\b/.test(body.trim());
}

/** The newest cutoff a reply among `comments` recorded, or null when sail never answered. */
export function cutoff(comments) {
  const times = comments.flatMap((comment) => {
    const found = MARKER.exec(comment.body);
    return found === null ? [] : [found[1]];
  });
  return times.sort().at(-1) ?? null;
}

/** The first line of `body`, at most 100 characters. */
function titleOf(body) {
  const line = body.trim().split('\n')[0].trim();
  return line.length > 100 ? `${line.slice(0, 99)}…` : line;
}

/**
 * The asks of `details` (a `PullRequestDetails`) made after `after`: each a high finding `P<n>` from `person`, oldest
 * first, with `through`, the newest one's time, and the logins left out because `people` names others.
 */
export function toAsks(details, after, people) {
  const later = (at) => after === null || (typeof at === 'string' && at > after);
  const candidates = [
    ...details.comments.map((comment) => ({ ...comment, at: comment.createdAt, file: '', what: 'comment' })),
    ...(details.reviewComments ?? []).map((comment) => ({
      ...comment,
      at: comment.createdAt,
      file: comment.line === undefined ? comment.path : `${comment.path}:${comment.line}`,
      what: 'review comment',
    })),
    ...(details.reviews ?? [])
      .filter((review) => review.state === 'changes_requested' || review.state === 'commented')
      .map((review) => ({ ...review, at: review.submittedAt, file: '', what: 'review' })),
  ].filter((each) => each.body.trim() !== '' && !fromSail(each.body) && later(each.at));
  const skipped = [];
  const kept = candidates.filter((each) => {
    if (people.length === 0 || people.includes(each.author)) return true;
    if (!skipped.includes(each.author)) skipped.push(each.author);
    return false;
  });
  kept.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));
  const findings = kept.map((each, index) => ({
    id: `P${index + 1}`,
    source: 'person',
    severity: 'high',
    file: each.file,
    title: titleOf(each.body),
    detail: `${each.author}'s ${each.what}${each.file === '' ? '' : ` on \`${each.file}\``}:\n\n${each.body.trim()}`,
  }));
  return { findings, after, through: kept.at(-1)?.at ?? null, skipped };
}
