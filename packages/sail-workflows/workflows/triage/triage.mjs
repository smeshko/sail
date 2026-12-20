// triage's library: everything the workflow decides without a model, pure of port calls and the process environment.
// The triage marker that ends its comment, finding an item's runs in the runs folder, which untriaged item is picked
// first, whether the item may be requeued, and the comment's text. Its stages call it; test/sail/triage.test.ts tests it.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export const CAUSES = ['transient', 'code', 'review', 'workflow', 'ticket'];
export const NEEDS_HUMAN = 'needs-human';

/**
 * The designation label each workflow's runs start from, by the workflow's name: what a requeue puts back. Each is a
 * label role (lib/builder.ts), which `designationLabels()` renames.
 */
export const LABELS = {
  factory: 'factory',
  chore: 'chore',
  hotfix: 'hotfix',
  groom: 'groom',
  review: 'factory',
  'review-light': 'review-light',
  respond: 'respond',
  'bug-finder': null,
  'dependency-watch': null,
  security: null,
};

/** `LABELS` with each role renamed as the builder's labels, `renamed`, name it: `{}` when none is. */
export function designationLabels(renamed = {}) {
  return Object.fromEntries(
    Object.entries(LABELS).map(([workflow, role]) => [workflow, role === null ? null : (renamed[role] ?? role)]),
  );
}

const MARKER = /<!-- sail:triage run=(\S+) cause=(transient|code|review|workflow|ticket) requeued=(true|false) -->/g;
const ULID = /-([0-9A-HJKMNP-TV-Z]{26})$/;

/** The line that ends triage's comment. `run` is the item's last run id, or null for an item with no run. */
export function marker({ run, cause, requeued }) {
  return `<!-- sail:triage run=${run ?? 'none'} cause=${cause} requeued=${requeued} -->`;
}

/** Every triage marker in a list of `{ body }` comments, in order. */
export function markers(comments) {
  return comments.flatMap(({ body }) =>
    [...String(body).matchAll(MARKER)].map((m) => ({ run: m[1], cause: m[2], requeued: m[3] === 'true' })),
  );
}

/** Whether a requeue was made: the last marker of some run says `requeued=true`. A requeue that failed is followed by a
 * correcting comment whose `requeued=false` marker names the same run, which undoes it. */
export function requeuedBefore(comments) {
  const last = new Map();
  for (const m of markers(comments)) last.set(m.run, m.requeued);
  return [...last.values()].some(Boolean);
}

/** The runs folder a run's `$SAIL_CONFIG` sits in, or null when the path is not a run directory's. */
export function runsFolder(sailConfig) {
  if (typeof sailConfig !== 'string') return null;
  const suffix = join('definition', '.sail', 'project.yaml');
  if (!sailConfig.endsWith(`/${suffix}`)) return null;
  return dirname(dirname(dirname(dirname(sailConfig))));
}

/** Each run's summary as `{ runId, workflow, source, status, stopReason, message, calls }`, less triage's own and unreadable ones. */
export function readRuns(folder) {
  if (folder === null || !existsSync(folder)) return [];
  const runs = [];
  for (const name of readdirSync(folder)) {
    const file = join(folder, name, 'summary.json');
    if (!existsSync(file)) continue;
    let summary;
    try {
      summary = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (summary === null || typeof summary !== 'object' || typeof summary.workflow !== 'string') continue;
    const workflow = summary.workflow.split('@')[0];
    if (workflow === 'triage') continue;
    runs.push({
      runId: summary.runId ?? basename(name),
      workflow,
      source: summary.source,
      status: summary.status,
      stopReason: summary.stopReason,
      message: typeof summary.message === 'string' ? summary.message : null,
      calls: Array.isArray(summary.calls) ? summary.calls : [],
    });
  }
  return runs;
}

const ulid = (runId) => ULID.exec(runId)?.[1] ?? runId;
const byStart = (a, b) => (ulid(a.runId) < ulid(b.runId) ? -1 : ulid(a.runId) > ulid(b.runId) ? 1 : 0);

/** Whether a run's own source names the item: its ticket key, or its pull request's number. Only such a run can be an
 * item's last run, so a comment, which anyone may write, never decides what is requeued or whether it was triaged. */
export function sourceNames(item, run) {
  const source = run.source ?? {};
  return item.kind === 'ticket'
    ? source.kind === 'ticket' && source.ticketKey === item.ref
    : source.kind === 'pr' && String(source.number) === item.ref;
}

/** The runs of an item's trail, oldest first: those whose source names it, and those whose id one of its comments holds. */
export function runsOf(item, runs, comments) {
  const text = comments.map((comment) => String(comment.body)).join('\n');
  return runs.filter((r) => sourceNames(item, r) || text.includes(r.runId)).sort(byStart);
}

/** Ruling 2: only a run that failed and did not choose to stop (a hand-over) or was not stopped by a person. */
export function requeueAllowed(lastRun) {
  if (!lastRun) return false;
  return lastRun.status === 'failed' && lastRun.stopReason !== 'workflow_failed' && lastRun.stopReason !== 'stopped';
}

/** Whether no marker names the item's last run (`none` when it has no run) or a run after it, such as one `sail clean`
 * has since removed. */
export function untriaged({ comments, lastRun }) {
  const run = lastRun?.runId ?? 'none';
  return !markers(comments).some((m) => m.run === run || (lastRun && ULID.test(m.run) && ulid(m.run) > ulid(run)));
}

/** Items by the ULID of their last run, ascending; those with no run after them: tickets by key, pull requests by number. */
export function oldestFirst(items) {
  const rank = (i) => (i.lastRun ? 0 : i.kind === 'ticket' ? 1 : 2);
  return [...items].sort((a, b) => {
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    if (rank(a) === 0) return byStart(a.lastRun, b.lastRun);
    return a.kind === 'ticket' ? a.ref.localeCompare(b.ref, 'en', { numeric: true }) : Number(a.ref) - Number(b.ref);
  });
}

/** Whether the item is requeued, and why not when it isn't, with each evidence quote marked found in the trail or not. */
export function decide({ item, diagnosis, trail }) {
  const evidence = diagnosis.evidence.map((e) => ({
    quote: e.quote,
    from: e.from,
    found: e.quote.trim() !== '' && trail.includes(e.quote),
  }));
  const refuse = (why) => ({ requeue: false, why, evidence });
  if (diagnosis.cause !== 'transient') return refuse('');
  if (item.lastRun === null) return refuse('no run could be read, so there is nothing to run again');
  if (!item.requeueAllowed) {
    if (item.lastRun.stopReason === 'workflow_failed')
      return refuse('its last run handed it over on purpose, so another run would stop the same way');
    if (item.lastRun.stopReason === 'stopped') return refuse('a person stopped its last run');
    return refuse(
      `its last run ended ${item.lastRun.status}${item.lastRun.stopReason ? ` (${item.lastRun.stopReason})` : ''}, which a new run cannot follow`,
    );
  }
  if (item.requeuedBefore) return refuse('it was already requeued once');
  if (item.label === null) return refuse("no designation label is known for its last run's workflow");
  if (!evidence.some((e) => e.found)) return refuse('no evidence quote was found in the trail');
  return { requeue: true, why: 'requeued', evidence };
}

/** triage's comment: the cause, each quote with where it is from, the next step, what was done, and the marker. */
export function commentBody({ item, diagnosis, decision, needsHuman = NEEDS_HUMAN }) {
  const lines = ['## sail triage', '', `Cause: ${diagnosis.cause}`, '', 'Evidence:', ''];
  for (const e of decision.evidence)
    lines.push(`- "${e.quote.replace(/\s+/g, ' ')}" (${e.from})${e.found ? '' : ' (not found in the trail)'}`);
  lines.push('', `Next step: ${diagnosis.nextStep}`, '');
  if (decision.requeue)
    lines.push(
      `Requeued: its last run failed on something transient, so \`${needsHuman}\` is off and \`${item.label}\` is back${item.kind === 'ticket' ? ', and it is unstarted' : ''}. a second stop will be commented instead.`,
    );
  else if (diagnosis.cause === 'transient') lines.push(`Not requeued: ${decision.why}.`);
  else lines.push(`Not requeued: it waits on a person, and \`${needsHuman}\` stays on.`);
  lines.push('', marker({ run: item.lastRun?.runId ?? null, cause: diagnosis.cause, requeued: decision.requeue }), '');
  return lines.join('\n');
}

/** The comment that corrects a requeue whose port call failed: what failed, that the item is back at `needs-human`, and a
 * `requeued=false` marker for the same run, so the failed requeue does not count as the one the item gets. */
export function requeueFailedBody({ item, diagnosis, failed, needsHuman = NEEDS_HUMAN }) {
  return [
    '## sail triage',
    '',
    `Requeue failed: ${failed}. The requeue the comment above announced did not happen: \`${needsHuman}\` is back on${item.kind === 'ticket' ? ' and the ticket was not moved' : ''}, and it waits on a person.`,
    '',
    marker({ run: item.lastRun?.runId ?? null, cause: diagnosis.cause, requeued: false }),
    '',
  ].join('\n');
}
