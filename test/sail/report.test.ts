// The review workflow's report stage, run as a script on the bindings the engine lays out, with a stub `sail` that
// records each port call it is asked for. The comment it posts must fit a host's limit whatever the record holds.
import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withTempRepo } from '../helpers/temp-repo';

interface Finding {
  id: string;
  source: string;
  severity: string;
  file: string;
  title: string;
  detail: string;
}
interface Nit {
  lens: string;
  file: string;
  title: string;
  detail: string;
}
interface Record {
  findings: Finding[];
  judgement: { summary: string; thin: { lens: string; why: string }[]; decisions: object[] } | null;
  rounds: object[];
  resolved: boolean;
  thin: { lens: string; why: string }[];
  open: { finding: string; detail: string }[];
  nits: Nit[];
  jevIncomplete?: { stage: string; note: string }[];
  criteria?: { id: string; file: string; rule: string; verdict: string; evidence: string }[];
  replay?: object;
}

const LIMIT = 60_000;
const SUMMARY = 'The pull request holds; one leak prefix is a fixture.';
const leak = (n: number): Finding => ({
  id: `L${n}`,
  source: 'leak-check',
  severity: 'high',
  file: `keys.ts:${n}`,
  title: `A tracker key other than ADW: prefix CIR, ${n} occurrences in 1 file`,
  detail: 'x',
});
const bug = (n: number, text = 'A bug'): Finding => ({
  id: `R${n}`,
  source: 'bugs',
  severity: 'medium',
  file: `src/a.ts:${n}`,
  title: `${text} ${n}`,
  detail: 'x',
});

/** A record of `findings`, each decided as `verdict(finding)` says, with the `open` ones still open. */
function record(
  findings: Finding[],
  verdict: (finding: Finding) => string,
  open: string[] = [],
  summary = SUMMARY,
  nits: Nit[] = [],
): Record {
  return {
    findings,
    judgement: {
      summary,
      thin: [],
      decisions: findings.map((finding) => ({
        finding: finding.id,
        verdict: verdict(finding),
        rationale: 'Because.',
        ticket: null,
      })),
    },
    rounds: [
      {
        round: 1,
        fixed: { fixes: [], body: null },
        checked: { items: [{ finding: 'R1', resolved: true, detail: 'ok' }], findings: [] },
        validated: true,
      },
    ],
    resolved: open.length === 0,
    thin: [],
    open: open.map((finding) => ({ finding, detail: `${finding} is not fixed` })),
    nits,
  };
}

/** Runs the stage on `value`: its exit code, stdout, the files it left in `$STAGE_OUT` and the port calls it made. */
async function report(value: Record, inRun?: { events: object[]; deeper?: boolean }) {
  return await withTempRepo((repo) => {
    // In a run directory the stage's output folder is `<run>/<NN>-report/call-1/out`, one level deeper for a later try.
    const run = join(repo.home, 'run');
    const out =
      inRun === undefined
        ? join(repo.home, 'out')
        : join(run, '07-report', 'call-1', ...(inRun.deeper ? ['try-2'] : []), 'out');
    const stageIn = join(repo.home, 'in');
    mkdirSync(out, { recursive: true });
    if (inRun !== undefined) {
      writeFileSync(join(run, 'run.json'), '{}');
      writeFileSync(join(run, 'events.ndjson'), `${inRun.events.map((event) => JSON.stringify(event)).join('\n')}\n`);
    }
    mkdirSync(stageIn);
    const files = {
      INPUT_RECORD: join(stageIn, 'record.json'),
      INPUT_PR: join(stageIn, 'pr.json'),
      INPUT_LABEL: join(stageIn, 'label.txt'),
    };
    writeFileSync(files.INPUT_RECORD, JSON.stringify(value));
    writeFileSync(files.INPUT_PR, JSON.stringify({ number: 7, url: 'fake://codehost/sail/pull/7' }));
    writeFileSync(files.INPUT_LABEL, 'factory\n');
    const bin = join(repo.home, 'bin');
    mkdirSync(bin);
    const calls = join(repo.home, 'calls.txt');
    writeFileSync(join(bin, 'sail'), `#!/bin/sh\necho "$*" >> '${calls}'\n`);
    chmodSync(join(bin, 'sail'), 0o755);
    const child = Bun.spawnSync([join(import.meta.dir, '../../packages/sail-workflows/stages/report/run.sh')], {
      cwd: repo.dir,
      env: {
        ...repo.env,
        ...files,
        PATH: `${bin}:${repo.env.PATH}`,
        SAIL_BUN: process.execPath,
        SAIL_PACKAGE: join(import.meta.dir, '../../packages/sail-workflows'),
        STAGE_OUT: out,
        RUN_ID: 'ADW-9-RUN',
      },
    });
    const read = (name: string) => readFileSync(join(out, name), 'utf8');
    return {
      code: child.exitCode,
      stdout: child.stdout.toString().trim(),
      stderr: child.stderr.toString(),
      full: read('REVIEW.md'),
      comment: read('COMMENT.md'),
      calls: readFileSync(calls, 'utf8').trim().split('\n'),
      out,
    };
  });
}
const size = (text: string) => Buffer.byteLength(text);

test('a report that fits is posted unchanged', async () => {
  const findings = Array.from({ length: 10 }, (_, i) => bug(i + 1));
  const result = await report(record(findings, () => 'drop'));
  expect(result.code).toBe(0);
  expect(result.comment).toBe(result.full);
  expect(result.comment).not.toContain('This report was shortened');
  expect(result.calls[0]).toBe(`port codehost comment 7 --body-file ${join(result.out, 'COMMENT.md')}`);
});

test('a report of several thousand findings is posted within the comment limit, the full one kept beside it', async () => {
  const findings = [
    ...Array.from({ length: 3990 }, (_, i) => leak(i + 1)),
    ...Array.from({ length: 10 }, (_, i) => bug(i + 1)),
  ];
  const result = await report(
    record(findings, (finding) => (finding.source === 'leak-check' ? 'drop' : 'fix'), ['R1', 'R2', 'R3']),
  );
  expect(result.code).toBe(0);
  expect(size(result.full)).toBeGreaterThan(65_536);
  for (const finding of findings) expect(result.full).toContain(`| ${finding.id} `);
  expect(size(result.comment)).toBeLessThanOrEqual(LIMIT);
  expect(result.comment).toContain('3 findings still open after 1 fix round');
  expect(result.comment).toContain(SUMMARY);
  expect(result.comment).toContain('- Round 1: 0 commits, 1/1 resolved, 0 new problems, validation passed');
  for (let n = 1; n <= 10; n++) expect(result.comment).toContain(`| R${n} A bug ${n} | bugs | medium | fix |`);
  expect(result.comment).not.toContain('| L1 ');
  for (const id of ['R1', 'R2', 'R3']) expect(result.comment).toContain(`- ${id}: ${id} is not fixed`);
  expect(result.comment).toContain('| leak-check | A tracker key other than ADW | drop | 3990 |');
  expect(result.comment).toContain(
    'This report was shortened to fit a comment: 3990 findings are collapsed to counts. The full report is `REVIEW.md` in the output of the report call of run ADW-9-RUN.',
  );
  expect(result.calls[0]).toContain(`--body-file ${join(result.out, 'COMMENT.md')}`);
});

test('a report whose kept findings alone exceed the limit is still posted within it', async () => {
  const findings = Array.from({ length: 4000 }, (_, i) => bug(i + 1, 'A bug that is described at some length'));
  const result = await report(
    record(
      findings,
      () => 'fix',
      findings.map((finding) => finding.id),
    ),
  );
  expect(result.code).toBe(0);
  expect(size(result.comment)).toBeLessThanOrEqual(LIMIT);
  expect(result.comment).toContain('4000 findings still open after 1 fix round');
  expect(result.comment).toContain('| bugs |  | fix | 4000 |');
  expect(result.comment).toContain('4000 findings open');
});

test('a judge summary of 200,000 characters is cut to fit, without splitting a character', async () => {
  const summary = '𝒮'.repeat(200_000);
  const result = await report(record([bug(1)], () => 'drop', [], summary));
  expect(result.code).toBe(0);
  const bytes = Buffer.from(result.comment);
  expect(bytes.length).toBeLessThanOrEqual(LIMIT);
  expect(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).toBe(result.comment);
  expect(result.comment).toContain('This report was shortened to fit a comment');
});

test('a record that is non-ASCII throughout is posted within the limit', async () => {
  const findings = Array.from({ length: 3000 }, (_, i) => bug(i + 1, '漢字のバグ'));
  const result = await report(record(findings, () => 'drop', [], '要約'.repeat(50)));
  expect(result.code).toBe(0);
  const bytes = Buffer.from(result.comment);
  expect(bytes.length).toBeLessThanOrEqual(LIMIT);
  expect(new TextDecoder('utf-8', { fatal: true }).decode(bytes)).toBe(result.comment);
  expect(result.comment).toContain('| bugs |  | drop | 3000 |');
});

test('a record that is not resolved still takes the label off after the comment', async () => {
  const result = await report(record([bug(1)], () => 'fix', ['R1']));
  expect(result.code).toBe(0);
  expect(result.calls.slice(1)).toEqual([
    'port codehost remove-label 7 factory',
    'port codehost add-label 7 needs-human',
  ]);
  expect(result.stdout).toBe('{"unlabelled":true}');
});

const nit = (lens: string, title: string, file = 'notes.txt', detail = 'y'): Nit => ({ lens, file, title, detail });

test('a record with two nits lists both under Nits and keeps its headline', async () => {
  const value = record([bug(1)], () => 'drop', [], SUMMARY, [
    nit('conventions', 'a stray space'),
    nit('bugs', 'a | pipe', 'src/a.ts', 'line one\nline two'),
  ]);
  const result = await report(value);
  expect(result.code).toBe(0);
  expect(result.comment).toBe(result.full);
  expect(result.full).toContain('### Nits\n\nNamed by the reviewers, below medium: not judged and not fixed.\n\n');
  expect(result.full).toContain('- conventions: a stray space (notes.txt): y\n');
  expect(result.full).toContain('- bugs: a \\| pipe (src/a.ts): line one line two\n');
  expect(result.full).toContain('Every finding to fix is fixed, and validation passes.');
  expect(result.full).not.toContain('| nit |');
});

test('a record with no nits has no Nits section', async () => {
  const result = await report(record([bug(1)], () => 'drop'));
  expect(result.full).not.toContain('### Nits');
});

test('a nit with no file prints no parentheses', async () => {
  const result = await report(record([bug(1)], () => 'drop', [], SUMMARY, [nit('tests', 'a gap', '')]));
  expect(result.full).toContain('- tests: a gap: y\n');
});

test('a record with no findings and one nit says no reviewer found anything at medium or above', async () => {
  const result = await report(record([], () => 'drop', [], SUMMARY, [nit('tests', 'a gap')]));
  expect(result.full).toContain('no reviewer found anything at medium or above.');
  expect(result.full).toContain('- tests: a gap (notes.txt): y');
});

test('a record with no findings claims nothing about the demonstration, whose unshown criteria are no findings', async () => {
  const result = await report(record([], () => 'drop'));
  expect(result.full).toContain(
    'No findings: validation passed, the leak check found nothing, the judge raised nothing, and no reviewer found anything at medium or above.',
  );
  expect(result.full).not.toContain('demonstration');
});

test('a report shortened to level 4 fits the comment limit and counts its nits, the full one listing them all', async () => {
  const long = 'x'.repeat(200_000);
  const findings = Array.from({ length: 4000 }, (_, i) => bug(i + 1, long));
  const nits = Array.from({ length: 15 }, (_, i) => nit('bugs', `nit ${i + 1} ${long}`));
  const result = await report(
    record(
      findings,
      () => 'fix',
      findings.map((finding) => finding.id),
      SUMMARY,
      nits,
    ),
  );
  expect(result.code).toBe(0);
  expect(size(result.comment)).toBeLessThanOrEqual(LIMIT);
  expect(result.comment).toContain('15 nits: see the full report.');
  for (let n = 1; n <= 15; n++) expect(result.full).toContain(`- bugs: nit ${n} x`);
});

const CREDITS = 'jev.ask: the TypeSafe account has no credits: TypeSafe answered 402 Payment Required: x';

test('two jevIncomplete entries sharing a note print one line naming both stages', async () => {
  const result = await report({
    ...record([], () => 'drop'),
    jevIncomplete: [
      { stage: 'leak-check', note: CREDITS },
      { stage: 'jev-triage', note: CREDITS },
    ],
  });
  expect(result.comment.split('\n').filter((line) => line.startsWith('Jev check incomplete'))).toEqual([
    `Jev check incomplete (leak-check, jev-triage): ${CREDITS}.`,
  ]);
});

test('jevIncomplete entries with two notes print two lines, and none prints no line', async () => {
  const two = await report({
    ...record([], () => 'drop'),
    jevIncomplete: [
      { stage: 'leak-check', note: 'one' },
      { stage: 'jev-triage', note: 'two' },
    ],
  });
  expect(two.comment.split('\n').filter((line) => line.startsWith('Jev check incomplete'))).toEqual([
    'Jev check incomplete (leak-check): one.',
    'Jev check incomplete (jev-triage): two.',
  ]);
  expect((await report(record([], () => 'drop'))).comment).not.toContain('Jev check incomplete');
});

const session = (key: string, costUsd: number) => ({
  type: 'harness:session_end',
  key,
  outcome: 'done',
  turns: 1,
  toolCalls: 0,
  denials: 0,
  usage: { inputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 1, costUsd },
});
const EVENTS = [
  { type: 'run:start' },
  session('review-conventions#1', 0.4),
  { type: 'script:exit', key: 'validate#1', usage: { costUsd: 99 } },
  session('judge#1', 0.02),
];

test('the comment and REVIEW.md state what the run spent on agent sessions up to the report', async () => {
  const result = await report(
    record([], () => 'drop'),
    { events: EVENTS },
  );
  expect(result.code).toBe(0);
  expect(result.full).toContain("This review's agent sessions cost $0.42 up to this report (run ADW-9-RUN).");
  expect(result.comment).toContain("This review's agent sessions cost $0.42 up to this report (run ADW-9-RUN).");
});

test('a later try, whose output folder is one level deeper, still finds the run directory', async () => {
  const result = await report(
    record([], () => 'drop'),
    { events: EVENTS, deeper: true },
  );
  expect(result.full).toContain('cost $0.42 up to this report');
});

test('a report outside a run directory writes no cost line and passes', async () => {
  const result = await report(record([], () => 'drop'));
  expect(result.code).toBe(0);
  expect(result.full).not.toContain('up to this report');
  expect(result.comment).not.toContain('agent sessions cost');
});

test('a shortened comment keeps the cost line', async () => {
  const findings = Array.from({ length: 3990 }, (_, i) => leak(i + 1));
  const result = await report(
    record(findings, () => 'drop'),
    { events: EVENTS },
  );
  expect(result.comment).toContain('This report was shortened');
  expect(result.comment).toContain('cost $0.42 up to this report');
});

const criterion = (id: string, verdict: string, evidence: string, file = '.sail/expertise/on-disk-state.md') => ({
  id,
  file,
  rule: 'A rule.',
  verdict,
  evidence,
});

test('a record with a passed and a failed criterion lists a row per id with its verdict and evidence', async () => {
  const value = record([bug(1)], () => 'fix');
  value.criteria = [
    criterion('on-disk-clean-break', 'pass', 'the schema is new'),
    criterion('start-paths-covered', 'fail', 'resume is not covered', '.sail/expertise/starting-runs.md'),
  ];
  const result = await report(value);
  for (const text of [result.full, result.comment]) {
    expect(text).toContain('### Criteria');
    expect(text).toContain('| on-disk-clean-break | .sail/expertise/on-disk-state.md | pass | the schema is new |');
    expect(text).toContain('| start-paths-covered | .sail/expertise/starting-runs.md | fail | resume is not covered |');
  }
});

test('a record with no criteria, or an empty list, has no Criteria section', async () => {
  const none = await report(record([bug(1)], () => 'fix'));
  expect(none.full).not.toContain('### Criteria');
  const empty = record([bug(1)], () => 'fix');
  empty.criteria = [];
  expect((await report(empty)).full).not.toContain('### Criteria');
});

test('a record too long for a comment posts a Criteria section of one line naming the failed id', async () => {
  const long = 'x'.repeat(200_000);
  const findings = Array.from({ length: 4000 }, (_, i) => bug(i + 1, long));
  const value = record(
    findings,
    () => 'fix',
    findings.map((finding) => finding.id),
  );
  value.criteria = [criterion('on-disk-clean-break', 'pass', 'ok'), criterion('start-paths-covered', 'fail', long)];
  const result = await report(value);
  expect(size(result.comment)).toBeLessThanOrEqual(LIMIT);
  expect(result.comment).toContain('2 criteria: 1 pass, 1 fail (start-paths-covered)');
  expect(result.full).toContain('| start-paths-covered |');
});

const replayed = (changed: { agreement: number; passRate: number; costPerRun: number }, dropped: string[]) => ({
  paths: ['packages/sail-workflows/stages/review-bugs/prompt.md'],
  clean: true,
  reason: null,
  base: { agreement: 0.9, passRate: 0.8, costPerRun: 0.4 },
  changed,
  dropped,
  costMarginPercent: 20,
  capUsd: 10,
  spentUsd: 3.2,
});

test('a record with a clean replay lists the three scores for the base and the changed definition', async () => {
  const value = record([bug(1)], () => 'fix');
  value.replay = replayed({ agreement: 0.9, passRate: 0.8, costPerRun: 0.44 }, []);
  const result = await report(value);
  for (const text of [result.full, result.comment]) {
    expect(text).toContain('### Replay');
    expect(text).toContain('Started by `packages/sail-workflows/stages/review-bugs/prompt.md`.');
    expect(text).toContain('| agreement | 0.90 | 0.90 | held |');
    expect(text).toContain('| pass rate | 0.80 | 0.80 | held |');
    expect(text).toContain('| $ per run | $0.40 | $0.44 | held |');
    expect(text).toContain('No score dropped.');
    expect(text).toContain('the replays spent $3.20 of a $10.00 cap.');
  }
});

test('a replay with a dropped score names it, and the report still counts the review mergeable', async () => {
  const value = record([bug(1)], () => 'fix');
  value.replay = replayed({ agreement: 0.85, passRate: 0.8, costPerRun: 0.4 }, ['agreement']);
  const result = await report(value);
  expect(result.full).toContain('| agreement | 0.90 | 0.85 | dropped |');
  expect(result.full).toContain('Dropped: agreement.');
  expect(result.stdout).toContain('"unlabelled":false');
});

test('a replay that is not clean says why and shows no scores', async () => {
  const value = record([bug(1)], () => 'fix');
  value.replay = {
    ...replayed({ agreement: 0, passRate: 0, costPerRun: 0 }, []),
    clean: false,
    reason: 'the replay passed its cap of $10.00',
    base: null,
    changed: null,
    spentUsd: null,
  } as never;
  const result = await report(value);
  expect(result.full).toContain('### Replay');
  expect(result.full).toContain('No clean replay: the replay passed its cap of $10.00.');
  expect(result.full).not.toContain('| agreement |');
});

test('a record with no replay has no Replay section', async () => {
  expect((await report(record([bug(1)], () => 'fix'))).full).not.toContain('Replay');
});

test('a record too long for a comment posts a Replay section of one line', async () => {
  const long = 'x'.repeat(200_000);
  const findings = Array.from({ length: 4000 }, (_, i) => bug(i + 1, long));
  const value = record(
    findings,
    () => 'fix',
    findings.map((finding) => finding.id),
  );
  value.replay = replayed({ agreement: 0.85, passRate: 0.8, costPerRun: 0.4 }, ['agreement']);
  const result = await report(value);
  expect(size(result.comment)).toBeLessThanOrEqual(LIMIT);
  expect(result.comment).toContain('### Replay\n\nDropped: agreement.');
  expect(result.comment).not.toContain('| agreement |');
});
