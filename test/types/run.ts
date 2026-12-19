// Run-level type cases: what run.stage(), run.all(), run.loop() and workflow() refuse, and what must compile.
// test/types/expect-error.test.ts proves that each directive's line fails with the code it names. Cases import only
// from `sail` and `sail/intakes`, because the harness checks a copy of this file in a temp directory.
import {
  agent,
  type CallOptions,
  file,
  fromStep,
  gitDiff,
  script,
  stage,
  type Untrusted,
  untrusted,
  value,
  workflow,
  z,
} from 'sail';
import { pr, scheduled, TicketInput, ticket } from 'sail/intakes';

/** Marks a value as read, so a case can be one expression. */
declare function read(...values: unknown[]): void;

const prompt = './prompt.md';
const permissions = { read: ['**'], write: ['$STAGE_OUT/**'], commands: [] };
const budget = { maxTurns: 10, maxUsd: 1, maxMinutes: 5 };

const SpecOutput = z.object({ summary: z.string() });
const TestReport = z.object({ ok: z.boolean(), failed: z.number() });
const Findings = z.object({ findings: z.array(z.string()) });
const Feedback = z.union([TestReport, Findings]);
const PrInfo = z.object({ url: z.string() });
/** A schema whose input and output differ: it parses a string into its length. */
const Length = z.string().transform((text) => text.length);

const spec = agent('spec', {
  prompt,
  consumes: { brief: file('brief.md') },
  produces: { 'spec.md': 'file' },
  output: SpecOutput,
  permissions,
  budget,
});
const implement = agent('implement', {
  prompt,
  consumes: { spec: file('spec.md'), feedback: value(Feedback).optional() },
  produces: { 'diff.patch': 'file' },
  output: z.object({ notes: z.string() }),
  permissions,
  budget,
});
/** A second agent on the brief, with an output of its own: a group's results are typed call by call. */
const triage = agent('triage', {
  prompt,
  consumes: { brief: file('brief.md') },
  output: Findings,
  permissions,
  budget,
});
const tests = script('tests', { run: './run.sh', produces: { 'junit.xml': 'file' }, output: TestReport });
const review = agent('review', {
  prompt,
  consumes: { spec: file('spec.md'), diff: gitDiff('origin/main...HEAD') },
  output: Findings,
  permissions,
  budget,
});
const Quote = z.object({ text: untrusted() });
const quote = script('quote', { run: './quote.sh', consumes: { quote: value(Quote) }, output: TestReport });
const measure = script('measure', { run: './measure.sh', consumes: { text: value(Length) }, output: TestReport });
const publish = stage('publish', {
  consumes: { ticket: value(TicketInput), spec: file('spec.md') },
  output: PrInfo,
  steps: [
    agent('describe', { prompt, produces: { 'pr-body.md': 'file' }, output: SpecOutput, permissions, budget }),
    script('open', { run: './open.sh', consumes: { description: fromStep('describe').output() }, output: PrInfo }),
  ],
});

export const compiles = workflow('compiles', { intake: ticket }, async (run) => {
  const key: string = run.input.ticketKey;
  const s = await run.stage(spec, { brief: run.intake.files['brief.md'] });
  if (s.outcome === 'blocked') return run.fail(`spec blocked on ${key}: ${s.reason}`);
  read(s.output.summary, s.files['spec.md']);

  for (const iteration of run.loop('fix', { max: 3, feedback: Feedback })) {
    const impl = await run.stage(implement, { spec: s.files['spec.md'], feedback: iteration.previous });
    if (impl.outcome === 'blocked') return run.fail(impl.reason);
    read(impl.output.notes, impl.files['diff.patch']);
    const t = await run.stage(tests);
    if (t.outcome === 'failed') {
      iteration.fail(t.output);
      continue;
    }
    const r = await run.stage(review, { spec: s.files['spec.md'] });
    if (r.outcome === 'blocked') return run.fail(r.reason);
    if (r.output.findings.length === 0) break;
    iteration.fail({ findings: r.output.findings });
  }

  await run.stage(implement, { spec: s.files['spec.md'] });
  await run.stage(tests, {});
  for (const iteration of run.loop('settle', { max: 2 })) {
    const previous: undefined = iteration.previous;
    read(previous);
    iteration.fail();
  }

  // A loop may resume its stages' sessions, and only with a boolean.
  for (const iteration of run.loop('resumed', { max: 2, resume: true })) iteration.fail();
  // run.handOver ends the workflow like run.fail, with an optional next step.
  if (run.input.ticketKey === 'none') return run.handOver('why', { nextStep: 'x' });
  // @ts-expect-error TS2353: nextStep is the only option
  if (run.input.ticketKey === 'bad') return run.handOver('why', { next: 'x' });
  // @ts-expect-error TS2769: a loop's resume is a boolean
  for (const _ of run.loop('resumed-twice', { max: 2, resume: 'yes' })) break;

  // A value binding takes what its schema parses, and a loop's feedback goes in raw and comes back parsed.
  await run.stage(measure, { text: 'abc' });
  // An untrusted() field is still a string to read, and a workflow supplies a plain string for it.
  const shown: string = run.input.title;
  read(shown);
  await run.stage(quote, { quote: { text: 'plain text' } });
  // The ticket's labels, links and attachments reach the workflow, and each provider string is still a string to read.
  const label: string | undefined = run.input.labels[0];
  const link: { url: string; title?: string | undefined } | undefined = run.input.links[0];
  const attachment: { name: string; url: string; mimeType?: string | undefined } | undefined = run.input.attachments[0];
  read(label, link, attachment);
  for (const iteration of run.loop('measure', { max: 2, feedback: Length })) {
    const previous: number | undefined = iteration.previous;
    read(previous);
    iteration.fail('abc');
  }

  // { onError: 'return' } hands an error back to the workflow, which rules it out before reading the output.
  const checked = await run.stage(tests, {}, { onError: 'return' });
  if (checked.outcome === 'error') return run.fail(checked.reason);
  read(checked.output.failed);
  const redone = await run.stage(implement, { spec: s.files['spec.md'] }, { onError: 'return' });
  const ended: 'done' | 'blocked' | 'error' = redone.outcome;
  read(ended);

  // run.all() types each call's result by its own stage, in the order given, and each narrows on its own outcome.
  const [specced, triaged] = await run.all([
    [spec, { brief: run.intake.files['brief.md'] }],
    [triage, { brief: run.intake.files['brief.md'] }],
  ]);
  if (specced.outcome === 'done') read(specced.output.summary, specced.files['spec.md']);
  if (triaged.outcome === 'blocked') return run.fail(triaged.reason);
  read(triaged.output.findings);
  // A stage that consumes nothing takes no bindings in a group either.
  const [ran] = await run.all([[tests]]);
  const scripted: 'passed' | 'failed' = ran.outcome;
  read(scripted, ran.output.failed, ran.files['junit.xml']);
  // { onError: 'return' } as a call's third element lets that call's result be an error.
  const [soft, hard] = await run.all([[tests, {}, { onError: 'return' }], [tests]]);
  if (soft.outcome === 'error') read(soft.reason);
  else read(soft.output.ok);
  read(hard.output.ok);
  // A group built with .map() over a list of stages: each call as const, and each result typed by the list's stages.
  const reviewers = [spec, triage];
  const reviews = await run.all(
    reviewers.map((reviewer) => [reviewer, { brief: run.intake.files['brief.md'] }] as const),
  );
  for (const each of reviews) if (each.outcome === 'blocked') read(each.reason);
  const none: [] = await run.all([]);
  read(none);

  const p = await run.stage(publish, { ticket: run.input, spec: s.files['spec.md'] });
  // describe, an agent step before open, may block the stage: blocked is ruled out before the output is read.
  if (p.outcome === 'blocked') return run.fail(`publish blocked: ${p.reason}`);
  const settled: 'passed' | 'failed' = p.outcome;
  read(settled, p.files['pr-body.md']);
  return p.output.url;
});

// A stage an earlier step can stop: a script step that fails ends it with its own output, and with the files the steps
// so far left; an agent step that blocks ends it blocked, with its reason.
const LintReport = z.object({ problems: z.array(z.string()) });
const checked = stage('checked', {
  consumes: { spec: file('spec.md') },
  output: Findings,
  steps: [
    script('lint', { run: './lint.sh', produces: { 'lint.txt': 'file' }, output: LintReport }),
    agent('review', {
      prompt,
      consumes: { spec: file('spec.md'), lint: fromStep('lint').file('lint.txt') },
      produces: { 'review.md': 'file' },
      output: Findings,
      permissions,
      budget,
    }),
  ],
});

export const stopped = workflow('stopped', { intake: ticket }, async (run) => {
  const c = await run.stage(checked, { spec: run.intake.files['brief.md'] });
  if (c.outcome === 'failed') {
    const problems: string[] = c.output.problems;
    read(problems, c.files['lint.txt']);
    // @ts-expect-error TS2339: lint stopped the stage, so its result holds lint's report, not review's findings
    read(c.output.findings);
    return run.fail('lint failed');
  }
  if (c.outcome === 'blocked') return run.fail(`review blocked: ${c.reason}`);
  const findings: string[] = c.output.findings;
  read(findings, c.files['review.md'], c.files['lint.txt']);

  const p = await run.stage(publish, { ticket: run.input, spec: c.files['review.md'] });
  // @ts-expect-error TS2339: describe may have blocked the stage, so its output can't be read until that is ruled out
  read(p.output);
  if (p.outcome === 'passed') {
    const url: string = p.output.url;
    read(url);
  }
  return undefined;
});

export const refuses = workflow('refuses', { intake: ticket }, async (run) => {
  const s = await run.stage(spec, { brief: run.intake.files['brief.md'] });
  const t = await run.stage(tests);
  const i = await run.stage(implement, { spec: run.intake.files['brief.md'] });

  // @ts-expect-error TS2739: a typed value where a file() is declared
  await run.stage(spec, { brief: run.input });
  // @ts-expect-error TS2741: the required binding `brief` is left out
  await run.stage(spec, {});
  // @ts-expect-error TS2554: the required binding `brief` is left out, with the bindings
  await run.stage(spec);
  // @ts-expect-error TS2740: a produced file where a value() is declared
  await run.stage(publish, { ticket: t.files['junit.xml'], spec: run.intake.files['brief.md'] });
  // @ts-expect-error TS2353: the engine resolves gitDiff(), so the workflow can't pass it
  await run.stage(review, { spec: run.intake.files['brief.md'], diff: run.intake.files['brief.md'] });
  // @ts-expect-error TS2353: spec declares no binding named `ticket`
  await run.stage(spec, { brief: run.intake.files['brief.md'], ticket: run.intake.files['ticket.json'] });
  // @ts-expect-error TS2353: tests declares no bindings at all
  await run.stage(tests, { brief: run.intake.files['brief.md'] });

  // @ts-expect-error TS2367: a script ends passed or failed, never done
  read(t.outcome === 'done');
  // @ts-expect-error TS2367: an agent ends done or blocked, never passed
  read(s.outcome === 'passed');
  // @ts-expect-error TS7053: tests produces no review.md
  read(t.files['review.md']);
  // @ts-expect-error TS2339: an agent's output can't be read until blocked is ruled out
  read(i.output);
  // @ts-expect-error TS2339: a script result has no reason
  read(t.reason);
  // @ts-expect-error TS2367: without { onError: 'return' }, an error never reaches the workflow
  read(t.outcome === 'error');

  // @ts-expect-error TS2322: a typed value where a file() is declared, in one call of a group
  await run.all([[tests], [spec, { brief: run.input }]]);
  // @ts-expect-error TS2741: the required binding `brief` is left out of a group's call
  await run.all([[spec, {}]]);
  const [unread] = await run.all([[spec, { brief: run.intake.files['brief.md'] }]]);
  // @ts-expect-error TS2339: a group's agent result can't be read until blocked is ruled out
  read(unread.output);
  // @ts-expect-error TS2367: without { onError: 'return' }, a group's call never hands back an error
  read(unread.outcome === 'error');
  // A list whose calls are a union, as a .map() choosing onError per call gives, keeps the error on every result.
  const mixed = [true, false].map((soft) =>
    soft ? ([tests, {}, { onError: 'return' }] as const) : ([tests] as const),
  );
  for (const either of await run.all(mixed)) {
    // @ts-expect-error TS2339: a call that may hand back an error can't be read before error is ruled out
    read(either.output);
  }

  // A call's conventions alone keep the narrow result: an error is never handed back, so reading it is refused.
  const kept = await run.stage(tests, {}, { conventions: ['AGENTS.md'] });
  // @ts-expect-error TS2367: conventions alone doesn't hand an error back
  read(kept.outcome === 'error');
  const both = await run.stage(tests, {}, { onError: 'return', conventions: ['AGENTS.md'] });
  // @ts-expect-error TS2339: with onError and conventions, the output can't be read until error is ruled out
  read(both.output);
  // Options typed as CallOptions may hold onError: 'return', so the call and a group's call keep the error.
  const chosen: CallOptions = run.input.ticketKey === 'X-1' ? { onError: 'return' } : {};
  const wide = await run.stage(tests, {}, chosen);
  // @ts-expect-error TS2339: options typed CallOptions may hand back an error, so the output can't be read yet
  read(wide.output);
  const [wideAll] = await run.all([[tests, {}, chosen]]);
  // @ts-expect-error TS2339: a group's call with options typed CallOptions may hand back an error too
  read(wideAll.output);
  // @ts-expect-error TS2769: conventions is a list of paths, not one path
  await run.stage(tests, {}, { conventions: 'AGENTS.md' });
  // @ts-expect-error TS2769: onError takes only 'return'
  await run.stage(tests, {}, { onError: 'ignore' });
  // @ts-expect-error TS2769: the required binding `brief` is left out, with the options
  await run.stage(spec, {}, { onError: 'return' });
  const e = await run.stage(tests, {}, { onError: 'return' });
  // @ts-expect-error TS2339: the output can't be read until error is ruled out
  read(e.output);

  if (s.outcome === 'blocked') return run.fail(s.reason);
  // @ts-expect-error TS2339: SpecOutput has no title
  read(s.output.title);

  for (const iteration of run.loop('fix', { max: 3, feedback: Feedback })) {
    // @ts-expect-error TS2353: the feedback is a test report or findings
    iteration.fail({ reason: 'flaky' });
  }

  // @ts-expect-error TS2322: a plain string is not Untrusted until its schema parses it
  const forged: Untrusted = 'plain text';
  read(forged);
  // @ts-expect-error TS2339: the ticket has no id: its key is what every port operation takes
  read(run.input.id);
  // @ts-expect-error TS2345: an intake is no stage: the engine runs it before any workflow code
  await run.stage(ticket);
  // @ts-expect-error TS2322: Length parses a string, so a number is what it parses to, not what it takes
  await run.stage(measure, { text: 3 });
  for (const iteration of run.loop('measure', { max: 2, feedback: Length })) {
    // @ts-expect-error TS2345: the feedback goes in as Length's input, a string
    iteration.fail(3);
  }
  return undefined;
});

// @ts-expect-error TS2345: a watched workflow must bound its concurrent runs
workflow('unbounded', { intake: ticket, watch: { every: '5m' } }, async () => undefined);
// @ts-expect-error TS2322: a watch interval is a number and s, m or h
workflow('vague', { intake: ticket, watch: { every: '5 min' }, maxConcurrentRuns: 1 }, async () => undefined);
// @ts-expect-error TS2322: a misspelt option is an error, not an unwatched workflow
workflow('misspelt', { intake: ticket, wacth: { every: '5m' } }, async () => undefined);

// A scheduled workflow bounds its runs, and is scheduled or watched, never both.
workflow('swept', { intake: scheduled, schedule: { every: '6h' }, maxConcurrentRuns: 1 }, async () => undefined);
// @ts-expect-error TS2345: a scheduled workflow must bound its concurrent runs
workflow('swept-unbounded', { intake: scheduled, schedule: { every: '6h' } }, async () => undefined);
workflow(
  'swept-vague',
  // @ts-expect-error TS2322: a schedule interval is a number and s, m or h
  { intake: scheduled, schedule: { every: '6 hours' }, maxConcurrentRuns: 1 },
  async () => undefined,
);
workflow(
  'swept-and-watched',
  // @ts-expect-error TS2322: a workflow is watched or scheduled, not both
  { intake: scheduled, schedule: { every: '6h' }, watch: { every: '5m' }, maxConcurrentRuns: 1 },
  async () => undefined,
);

// Any workflow may ignore prerequisites, watched or not: the option covers a manual start as well as the queue.
workflow('independent', { intake: ticket, ignorePrerequisites: true }, async () => undefined);
// @ts-expect-error TS2322: ignorePrerequisites is on or off, not a word
workflow('loose', { intake: ticket, ignorePrerequisites: 'yes' }, async () => undefined);

// A pull-request run's input: the host's text is untrusted, and the head sha and the files are the run's own.
export const reviewsPr = workflow('reviews-pr', { intake: pr }, async (run) => {
  const body: Untrusted = run.input.body;
  const title: Untrusted = run.input.title;
  const comment: Untrusted | undefined = run.input.comments[0]?.body;
  const headSha: string = run.input.headSha;
  read(body, title, comment, headSha, run.intake.files['diff.patch'], run.intake.files['pr.json']);
  // @ts-expect-error TS2322: the head sha is the run's own, never text from the host
  const marked: Untrusted = run.input.headSha;
  read(marked);
  return undefined;
});
