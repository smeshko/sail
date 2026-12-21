// Applies the actions in $INPUT_ACTIONS (the verdict) to the ticket in $INPUT_TICKETKEY. For a `planned` verdict it
// attaches $INPUT_PLAN, the plan.md the plan stage wrote, with an AttachedPlan trailer (packages/sail-workflows/lib/plan.ts) as its last
// line: the plan's structured part, this run, the commit the workspace stands on and when it was attached, which is how
// the factory finds the plan. Then it comments report.md, a `## Plan` section for a planned ticket, an `## Open questions`
// section rendered from the verdict's questions, a `## Ticket route` section when the verdict took one and an `## Actions`
// section on it, then swaps the label in $INPUT_LABEL for the verdict's outcome, `groomed`, `manual`, `open-questions`,
// or the labels of its ticket route (`chore`; `planned` and `factory`), taking off the other routes' labels the ticket carries. The swap is
// tried three times, a second apart, as open.sh does for its comment, so a short provider failure after the report is
// posted does not fail the step. The report ends with a line naming the run, and the step reads the ticket first and
// comments only when no comment holds that line: a later try has a fresh $STAGE_OUT, so the guard lives on the ticket.
// A seeded run takes the runs it was seeded from as its own (packages/sail-workflows/lib/own-runs.mjs), so rerunning act
// after a source's act failed past its comment posts no second report.
// When the report was already posted, `comment` in the output is the ticket's URL, and a plan already attached under
// an own run's title is not attached again. An action
// the port refuses is listed as failed and stops nothing. The comment goes before the labels, so a run that fails before
// the end leaves the ticket designated. A `related` the port kept as `blocks` is listed with the block. Every action sets a whole value (a description, a state, a relation, a label), so
// a retry that applies it again changes nothing. A `split` files each slice with `create` (the designation label, the
// original's type, platform and source labels, and a body ending with the line `Split from <KEY> (slice <i> of <n>) by
// sail run <RUN_ID>.`), relates each to the original, blocks each by the slice before it and the original by the last. It
// runs after the other actions, and a failure of it stops the step, so the original keeps its label and gets no report.
// A slice is filed once per run: a later try finds the ones this run or its source filed by their line and reuses them, and a ticket an
// earlier run split, whose slices are still open, stops the step.
// A `groomed` verdict with `waitsOn` is a held plan: the comment gets a `## Waits on` section before `## Actions` and
// ends with the `<!-- sail:groom-waits KEY… -->` marker (packages/sail-workflows/lib/prerequisites.mjs) just before the run's line.
// With $INPUT_MOVEREADY on, a `routed` or `planned` ticket in an unstarted state moves to the team's unstarted one, such
// as Todo, listed under `## Actions`.
// Prints the Acted.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const read = (name) => readFileSync(process.env[name], 'utf8');
const ticketKey = read('INPUT_TICKETKEY').trim();
const label = read('INPUT_LABEL').trim();
const verdict = JSON.parse(read('INPUT_ACTIONS'));
const report = read('INPUT_REPORT').trimEnd();
// The labels by role, as groom's builder names them: each role's own name when the binding is left out.
const renamed = process.env.INPUT_LABELS ? JSON.parse(read('INPUT_LABELS')) : {};
const as = (role) => renamed[role] ?? role;
const routesLib = await import(pathToFileURL(join(process.env.SAIL_PACKAGE, 'lib', 'ticket-routes.mjs')).href);
const { waitsMarker } = await import(pathToFileURL(join(process.env.SAIL_PACKAGE, 'lib', 'prerequisites.mjs')).href);
const { ownRuns } = await import(pathToFileURL(join(process.env.SAIL_PACKAGE, 'lib', 'own-runs.mjs')).href);
/** This run and the runs it was seeded from: what any of them posted, attached or filed counts as this run's. */
const OWN_RUNS = ownRuns();
const planDoc = process.env.INPUT_PLAN ? read('INPUT_PLAN').trimEnd() : null;
if (verdict.outcome === 'planned' && (planDoc === null || verdict.plan === null)) {
  throw new Error('a planned verdict needs its plan.md and its plan');
}

/**
 * Each label group: $INPUT_LABELGROUPS when the builder names a repository's own, sail's as its AGENTS.md names them
 * otherwise. A `labels` action takes off the group's other labels before it adds its own, and a split's slices carry
 * the original's.
 */
const GROUPS = process.env.INPUT_LABELGROUPS
  ? JSON.parse(read('INPUT_LABELGROUPS'))
  : {
      type: ['feature', 'bug', 'refactoring'],
      platform: ['core', 'cli', 'dashboard'],
      source: ['dogfooding', 'code-review', 'field-report', 'bug-finder'],
    };

/** Runs `sail port …`, failing the step when it fails: its one line of JSON. */
function port(args) {
  const result = spawnSync('sail', ['port', ...args], { encoding: 'utf8' });
  if (result.status !== 0) {
    throw Object.assign(new Error(`sail port ${args.join(' ')}: ${result.stderr.trim()}`), {
      reason: result.stderr.trim(),
    });
  }
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
}

/** Runs `port(args)` up to three times, a second apart, and fails with the third failure. */
function tried(args) {
  for (let attempt = 1; ; attempt++) {
    try {
      return port(args);
    } catch (error) {
      if (attempt === 3) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
  }
}

const scratch = mkdtempSync(join(tmpdir(), 'groom-'));

/** Sets `key`'s description from a file, so a description of any size and character reaches the port intact. */
function describe(key, description, title) {
  const args = ['ticket-source', 'edit', key];
  if (description !== undefined) {
    const bodyFile = join(scratch, 'description.md');
    writeFileSync(bodyFile, description);
    args.push('--body-file', bodyFile);
  }
  if (title !== undefined) args.push('--title', title);
  port(args);
}

/** Applies one action through the port: what it did, as the Actions section words it. */
function apply(action) {
  if (action.kind === 'edit') {
    // A title-only edit sends no body, so the description stays as it is.
    describe(ticketKey, action.description, action.title);
    const fields = [action.title !== undefined && 'title', action.description !== undefined && 'description'];
    return `edit ${fields.filter(Boolean).join(' and ')}`;
  }
  if (action.kind === 'manual') return `manual (${action.reason})`;
  if (action.kind === 'cancel') {
    port(['ticket-source', 'update', ticketKey, '--state', 'canceled']);
    return `cancel (${action.reason})`;
  }
  if (action.kind === 'merge') {
    // The survivor takes in every ask before any ticket is canceled, so a failure midway loses none of them.
    describe(action.into, action.description);
    for (const key of action.absorb) port(['ticket-source', 'relate', key, '--kind', 'duplicate', '--to', action.into]);
    return `merge ${action.absorb.join(', ')} into ${action.into}`;
  }
  if (action.kind === 'labels') {
    const chosen = [action.set.type, action.set.platform, action.set.source].filter((name) => name !== undefined);
    // Linear lets a ticket carry one label of each group, so the group's others it carries come off first. A label the
    // ticket lacks is left alone: Linear refuses to remove a label the team has none of, such as a new source label.
    const carried = port(['ticket-source', 'get', ticketKey]).labels;
    for (const name of Object.values(GROUPS).flat()) {
      if (!chosen.includes(name) && carried.includes(name)) port(['ticket-source', 'remove-label', ticketKey, name]);
    }
    for (const name of chosen) port(['ticket-source', 'add-label', ticketKey, name]);
    return `labels ${chosen.join(', ')}`;
  }
  if (action.kind === 'blocked_by') {
    // The port writes a blocked-by side from the other ticket: `to` blocks this one.
    port(['ticket-source', 'relate', action.to, '--kind', 'blocks', '--to', ticketKey]);
    return action.why === undefined ? `blocked_by ${action.to}` : `blocked_by ${action.to} (${action.why})`;
  }
  const other = action.kind === 'duplicate' ? action.of : action.to;
  const answer = port(['ticket-source', 'relate', ticketKey, '--kind', action.kind, '--to', other]);
  // A pair has one relation: a related on a pair that has blocks leaves the block, which the port answers.
  if (action.kind === 'related' && answer.kind === 'blocks') {
    return `related ${other} (kept as blocks: ${answer.ticketKey} blocks ${answer.to})`;
  }
  return `${action.kind} ${other}`;
}

/** The tickets a `split` filed, in order. */
const filed = [];

/** A slice's description: its scope, what done means, and the line that names its origin. */
function sliceBody(slice, index, count) {
  const done = slice.acceptance.map((each) => `- ${each}`).join('\n');
  const origin = `Split from ${ticketKey} (slice ${index + 1} of ${count}) by sail run ${process.env.RUN_ID}.`;
  return `${slice.description.trimEnd()}\n\n## Done when\n\n${done}\n\n${origin}\n`;
}

const ORIGIN = /^Split from (\S+) \(slice (\d+) of \d+\) by sail run (\S+)\.$/;

/**
 * The open tickets an earlier split of this ticket filed: this run's, by their slice's number, which a later try reuses
 * instead of filing again, and another run's, which stop the step.
 */
function earlier() {
  const mine = new Map();
  const others = [];
  for (const state of ['unstarted', 'started']) {
    for (const listed of port(['ticket-source', 'list', '--state', state])) {
      for (const line of (listed.description ?? '').split('\n')) {
        const found = ORIGIN.exec(line.trim());
        if (found === null || found[1] !== ticketKey) continue;
        if (OWN_RUNS.includes(found[3])) mine.set(Number(found[2]), listed);
        else others.push({ key: listed.ticketKey, run: found[3] });
      }
    }
  }
  if (others.length > 0) {
    const runs = [...new Set(others.map((each) => each.run))].join(', ');
    throw new Error(`already split by sail run ${runs}: ${others.map((each) => each.key).join(', ')}`);
  }
  return mine;
}

/** Files the slices of a split, relates and chains them, and blocks the original by the last: what it did. */
function split(action) {
  const carried = port(['ticket-source', 'get', ticketKey]).labels;
  const labels = [
    label,
    ...Object.values(GROUPS)
      .flat()
      .filter((name) => carried.includes(name)),
  ];
  const count = action.slices.length;
  const filedBefore = earlier();
  for (const [index, slice] of action.slices.entries()) {
    const reused = filedBefore.get(index + 1);
    if (reused !== undefined) {
      filed.push({ ticketKey: reused.ticketKey, url: reused.url, title: slice.title });
      continue;
    }
    const bodyFile = join(scratch, `slice-${index + 1}.md`);
    writeFileSync(bodyFile, sliceBody(slice, index, count));
    const args = ['ticket-source', 'create', '--title', slice.title, '--body-file', bodyFile];
    for (const name of labels) args.push('--label', name);
    const created = port(args);
    filed.push({ ticketKey: created.ticketKey, url: created.url, title: slice.title });
  }
  for (const slice of filed) port(['ticket-source', 'relate', slice.ticketKey, '--kind', 'related', '--to', ticketKey]);
  for (const [index, slice] of filed.entries()) {
    const previous = filed[index - 1];
    if (previous !== undefined)
      port(['ticket-source', 'relate', previous.ticketKey, '--kind', 'blocks', '--to', slice.ticketKey]);
  }
  const last = filed.at(-1);
  port(['ticket-source', 'relate', last.ticketKey, '--kind', 'blocks', '--to', ticketKey]);
  return `split into ${filed.map((each) => each.ticketKey).join(', ')} (${action.reason})`;
}

/** The action as the Actions section names it before it is applied. */
function named(action) {
  if (['edit', 'cancel', 'labels', 'manual', 'split'].includes(action.kind)) return action.kind;
  if (action.kind === 'merge') return `merge ${action.absorb.join(', ')} into ${action.into}`;
  return `${action.kind} ${action.kind === 'duplicate' ? action.of : action.to}`;
}

const applied = [];
const failed = [];
for (const action of verdict.apply) {
  // A split that fails stops the step: the original keeps its label, since no slice carries its work.
  if (action.kind === 'split') {
    applied.push(split(action));
    continue;
  }
  try {
    applied.push(apply(action));
  } catch (error) {
    failed.push(`${named(action)} (${(error.reason ?? error.message).split('\n')[0]})`);
  }
}

// A ticket left ready for work moves to the team's unstarted state (such as Todo from Backlog) when $INPUT_MOVEREADY is
// on. sail folds triage and backlog into `unstarted`, so a started, completed or canceled ticket is left alone, and a
// ticket already there is not listed. A move the port refuses is listed as failed and stops nothing.
const moveReady = process.env.INPUT_MOVEREADY ? JSON.parse(read('INPUT_MOVEREADY')) === true : false;
if (moveReady && (verdict.outcome === 'routed' || verdict.outcome === 'planned')) {
  try {
    const before = port(['ticket-source', 'get', ticketKey]).state;
    if (before.type === 'unstarted') {
      const after = port(['ticket-source', 'update', ticketKey, '--state', 'unstarted']).state;
      if (after.name !== before.name) applied.push(`move ${before.name} to ${after.name}`);
    }
  } catch (error) {
    failed.push(`move to unstarted (${(error.reason ?? error.message).split('\n')[0]})`);
  }
}

/** The `## Ticket route` section: the route a `routed` or `planned` verdict took, who named it and why. */
function routeSection(route) {
  const yes = route.yes === null || route.yes === undefined ? '' : ` (${route.yes.toFixed(2)})`;
  const line =
    route.by === 'jev'
      ? `\`${route.route}\`, named by Jev${yes}: ${route.reason}`
      : route.by === 'decide'
        ? `\`${route.route}\`, named by the judge: ${route.reason}`
        : `\`${route.route}\`: ${route.reason}`;
  return ['## Ticket route', '', line];
}

const section = [
  '## Actions',
  '',
  ...applied.map((line) => `- applied: ${line}`),
  ...verdict.reported.map((line) => `- reported, not marked: ${line}`),
  ...failed.map((line) => `- failed: ${line}`),
];
if (section.length === 2) section.push('- none');
/** The labels the ticket ends with: the outcome, or the labels of its ticket route (`planned` and `factory` for the plan-driven one). */
// A route's labels in the criteria file are roles, each put on as its label.
const routes = routesLib
  .readRoutes(process.env.SAIL_PACKAGE)
  .map((entry) => ({ ...entry, labels: entry.labels.map(as) }));
const routedLabels = verdict.route === undefined ? undefined : routesLib.labelsOf(routes, verdict.route.route);
const outcomeLabels =
  verdict.outcome === 'routed' || verdict.outcome === 'planned'
    ? (routedLabels?.labels ?? [as('planned'), as('factory')])
    : [as(verdict.outcome)];
section.push('', `Labelled ${outcomeLabels.map((name) => `\`${name}\``).join(' and ')}.`);

/**
 * The questions as a numbered list: each option with what it means, the recommended one marked, then why and the cites.
 * Each sub-line is indented by its item's marker width, so it stays in the item, and a blank line keeps Why out of the
 * last option's bullet.
 */
function questioned(questions) {
  if (questions.length === 0) return ['## Open questions', '', '- none'];
  const lines = ['## Open questions', ''];
  questions.forEach((question, index) => {
    const marker = `${index + 1}. `;
    const indent = ' '.repeat(marker.length);
    lines.push(`${marker}${question.ask}`);
    for (const { option, means } of question.options) {
      lines.push(
        option === question.recommend
          ? `${indent}- **${option} (recommended)**: ${means}`
          : `${indent}- ${option}: ${means}`,
      );
    }
    lines.push('', `${indent}Why: ${question.why} (${question.cites.map((cite) => `\`${cite}\``).join(', ')})`, '');
  });
  lines.pop();
  return lines;
}

const current = port(['ticket-source', 'get', ticketKey]);

/**
 * Attaches plan.md with its AttachedPlan trailer, unless this run attached it already: the attachment's URL. The
 * trailer is one HTML comment, so the plan reads the same in Markdown, and the factory parses the line back.
 */
function attachPlan() {
  const title = `plan.md (sail run ${process.env.RUN_ID})`;
  const titles = OWN_RUNS.map((run) => `plan.md (sail run ${run})`);
  const already = current.attachments.find((each) => titles.includes(each.name));
  if (already !== undefined) return already.url;
  const base = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (base.status !== 0) throw new Error(`git rev-parse HEAD: ${base.stderr.trim()}`);
  const trailer = {
    version: 1,
    ...verdict.plan,
    run: process.env.RUN_ID,
    base: base.stdout.trim(),
    attachedAt: new Date().toISOString(),
  };
  const file = join(process.env.STAGE_OUT, 'plan.md');
  writeFileSync(file, `${planDoc}\n\n<!-- sail:plan ${JSON.stringify(trailer)} -->\n`);
  const args = ['ticket-source', 'attach', ticketKey, '--file', file, '--title', title];
  return tried([...args, '--content-type', 'text/markdown']).url;
}

const attached = verdict.outcome === 'planned' ? attachPlan() : null;

/** The plan's risk and tasks, so a reader of the comment sees what the factory will do without opening the file. */
function planned() {
  if (verdict.plan === null || attached === null) return [];
  return [
    '## Plan',
    '',
    `Risk: ${verdict.plan.risk}. The factory implements the attached [plan.md](${attached}):`,
    '',
    ...verdict.plan.tasks.map((task) => `- ${task.id} (${task.type}): ${task.title}`),
    '',
  ];
}

const routed = verdict.route === undefined ? '' : `${routeSection(verdict.route).join('\n')}\n\n`;
/** A held plan: the open prerequisites its plan waits on, and the marker triage's regroom stage reads back. */
const waitsOn = verdict.waitsOn ?? [];
const waits =
  waitsOn.length === 0
    ? ''
    : `## Waits on\n\n${waitsOn.map((key) => `- ${key}`).join('\n')}\n\nThe plan waits until these are done; the triage workflow puts \`groom\` back then.\n\n`;
const marker = `sail run ${process.env.RUN_ID} groomed this ticket.`;
const body = join(process.env.STAGE_OUT, 'comment.md');
writeFileSync(
  body,
  `${report}\n\n${[...planned(), ...questioned(verdict.questions)].join('\n')}\n\n${routed}${waits}${section.join('\n')}\n\n${waitsOn.length === 0 ? '' : `${waitsMarker(waitsOn)}\n`}${marker}\n`,
);
const markers = OWN_RUNS.map((run) => `sail run ${run} groomed this ticket.`);
const posted = current.comments.some((each) => each.body.split('\n').some((line) => markers.includes(line.trim())));
const comment = posted ? { url: current.url } : port(['ticket-source', 'comment', ticketKey, '--body-file', body]);
for (const name of outcomeLabels) tried(['ticket-source', 'add-label', ticketKey, name]);
// A regroomed ticket can carry the labels of another ticket route, and a `routed` or `planned` one drops them, with a
// label the ticket lacks left alone: Linear refuses to remove a label the team has none of.
if (verdict.outcome === 'routed' || verdict.outcome === 'planned') {
  for (const name of routedLabels?.others ?? []) {
    if (current.labels.includes(name)) tried(['ticket-source', 'remove-label', ticketKey, name]);
  }
}
// A regroomed ticket can carry `factory`; a manual ticket is not the factory's. A ticket that ends with no ticket route
// (manual, groomed or open-questions) drops every route's label it carries, so no route's watch dispatches it.
if (verdict.outcome === 'manual') tried(['ticket-source', 'remove-label', ticketKey, as('factory')]);
if (verdict.outcome !== 'routed' && verdict.outcome !== 'planned') {
  for (const name of new Set(routes.flatMap((entry) => entry.labels))) {
    const done = verdict.outcome === 'manual' && name === as('factory');
    if (!done && current.labels.includes(name)) tried(['ticket-source', 'remove-label', ticketKey, name]);
  }
}
// A ticket ruled manual before and groomed to another outcome now is no longer waiting on a person.
if (verdict.outcome !== 'manual' && current.labels.includes(as('manual')))
  tried(['ticket-source', 'remove-label', ticketKey, as('manual')]);
const relabelled = tried(['ticket-source', 'remove-label', ticketKey, label]);
console.log(
  JSON.stringify({
    applied,
    reported: verdict.reported,
    failed,
    comment: comment.url,
    unlabelled: !relabelled.labels.includes(label),
    labelled: outcomeLabels,
    attached,
    filed,
  }),
);
