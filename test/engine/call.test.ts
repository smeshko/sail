// The script step's contract end to end: runCall() in a temporary repository, each result.json read back from disk.
import { expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { createClaudeCodeHarness } from '../../src/adapters/claude-code/harness';
import { createFakeHarness, type ScriptedAnswer } from '../../src/adapters/fake/harness';
import { FEEDBACK_SOURCE } from '../../src/engine/agent-prompt';
import type { Supplied } from '../../src/engine/bindings';
import { type CallRequest, callProblems, runCall } from '../../src/engine/call';
import { callPaths, nextTry } from '../../src/engine/call-dir';
import type { ContractError } from '../../src/engine/contract';
import { formatIssue, validateDocument } from '../../src/engine/schemas';
import { createSessionKeeper } from '../../src/engine/sessions';
import { createBus } from '../../src/events/bus';
import { createEventsFile, EVENTS_FILE, ndjsonConsumer, nextSeq, readEvents } from '../../src/events/consumers/ndjson';
import { summarize } from '../../src/events/summary';
import type { Emit, NewEvent, SailEvent } from '../../src/events/types';
import type { Harness } from '../../src/ports/harness';
import {
  agent,
  countItems,
  doc,
  file,
  hasSections,
  noPlaceholders,
  type StageDefinition,
  script,
  value,
  z,
} from '../../src/sdk/index';
import { scriptedQuery, specSession } from '../helpers/claude-code';
import { steppingClock } from '../helpers/clock';
import { runStart } from '../helpers/events';
import { recording } from '../helpers/scripted-harness';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const RUN_ID = 'tests-01ARYZ6S410000000000000000';
const golden = join(import.meta.dir, '..', 'fixtures', 'runs', 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N');

const TestReport = z.object({
  ok: z.boolean(),
  total: z.number().int(),
  failed: z.number().int(),
  durationMs: z.number().int(),
  failures: z.array(z.object({ test: z.string(), file: z.string(), message: z.string() })),
});

const REPORT = '{"ok":%s,"total":1,"failed":%s,"durationMs":5,"failures":[]}';

/** Exits with the code bound as `exit`, after writing junit.xml and a report that agrees with it. */
const BY_BINDING = `echo "<testsuites/>" > "$STAGE_OUT/junit.xml"
code=$(cat "$INPUT_EXIT")
if [ "$code" = 0 ]; then printf '${REPORT}\\n' true 0; else printf '${REPORT}\\n' false 1; fi
exit "$code"`;

interface Stage {
  request: (definition: StageDefinition, supplied?: Record<string, Supplied>) => CallRequest;
  run: (body: string) => void;
}

/** `.sail/stages/tests/` in the repository, with a run directory under `.sail-runs/`. */
function tests(repo: TempRepo): Stage {
  const stageDir = join(repo.dir, '.sail', 'stages', 'tests');
  mkdirSync(stageDir, { recursive: true });
  return {
    request: (definition, supplied = {}) => ({
      runDir: join(repo.dir, '.sail-runs', RUN_ID),
      runId: RUN_ID,
      stageIndex: 0,
      call: 1,
      definition,
      stageFile: join(stageDir, 'stage.ts'),
      workspace: repo.dir,
      root: repo.dir,
      branch: 'sail/FAKE-1',
      config: join(repo.dir, '.sail', 'project.yaml'),
      supplied,
      graceMs: 500,
    }),
    run: (body) => {
      writeFileSync(join(stageDir, 'run.sh'), `#!/bin/bash\n${body}\n`);
      chmodSync(join(stageDir, 'run.sh'), 0o755);
    },
  };
}

const testsStep = (options: { timeoutSeconds?: number } = {}) =>
  script('tests', {
    run: './run.sh',
    consumes: { exit: value(z.number()) },
    produces: { 'junit.xml': 'file' },
    output: TestReport,
    ...options,
  });

const exitWith = (code: number): Record<string, Supplied> => ({ exit: { kind: 'value', value: code, from: '--bind' } });

/** Reads result.json back from disk and checks it against sail.result.v1. */
function readBack(path: string): Record<string, unknown> {
  const result = JSON.parse(readFileSync(path, 'utf8'));
  expect(validateDocument('sail.result.v1', result).map(formatIssue)).toEqual([]);
  console.log(`${result.key} ${result.outcome}${result.errors ? `  ${JSON.stringify(result.errors)}` : ''}`);
  return result;
}

test('a tests stage ends passed on exit 0 and failed on exit 1, with its typed report', async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    s.run(BY_BINDING);
    for (const [code, outcome, ok] of [
      [0, 'passed', true],
      [1, 'failed', false],
    ] as const) {
      const request = { ...s.request(testsStep(), exitWith(code)), call: code + 1 };
      const { paths } = await runCall(request);
      const result = readBack(paths.result);
      expect(result).toMatchObject({
        key: `tests#${code + 1}`,
        outcome,
        output: { ok, total: 1, failed: ok ? 0 : 1, durationMs: 5, failures: [] },
        consumed: { exit: '--bind' },
        exit: { code, mapped: outcome },
      });
      expect(Object.keys(result.files as object)).toEqual(['junit.xml']);
      expect(readdirSync(paths.dir).sort()).toEqual(['in', 'out', 'result.json', 'stderr.log', 'stdout.log']);
      expect(readdirSync(paths.out)).toEqual(['junit.xml']);
      expect(readdirSync(paths.stageIn)).toEqual(['exit.json']);
    }
  });
});

test('invalid JSON on stdout is error with the parse error, and a wrong shape is error with the Zod message', async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    s.run(`echo "<testsuites/>" > "$STAGE_OUT/junit.xml"\necho 'not json'`);
    const notJson = readBack((await runCall(s.request(testsStep(), exitWith(0)))).paths.result);
    expect(notJson).toMatchObject({ outcome: 'error', output: null });
    expect(notJson.errors).toEqual([
      { reason: 'invalid_output', message: expect.stringMatching(/^the last stdout line is not JSON: /) },
    ]);

    s.run(`echo "<testsuites/>" > "$STAGE_OUT/junit.xml"\necho '{"ok":true}'`);
    const shape = readBack((await runCall({ ...s.request(testsStep(), exitWith(0)), call: 2 })).paths.result);
    expect(shape.errors).toEqual([
      {
        reason: 'invalid_output',
        message: expect.stringContaining('expected number, received undefined\n  → at total'),
      },
    ]);
  });
});

test('a missing declared file is error, naming the file', async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    s.run(`printf '${REPORT}\\n' true 0`);
    const result = readBack((await runCall(s.request(testsStep(), exitWith(0)))).paths.result);
    expect(result).toMatchObject({
      outcome: 'error',
      files: {},
      errors: [{ reason: 'missing_file', message: "'junit.xml' was not produced in $STAGE_OUT" }],
    });
  });
});

// That the group's grandchildren die with it is test/engine/process.test.ts's: a timeout starts at spawn, and a loaded
// machine can fire it before bash has started one.
test('a timeout ends in error within the grace period', async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    // exec, so the leader is the sleep: a bash waiting for a child the same SIGTERM kills can exit 143 instead.
    s.run('exec sleep 5');
    const started = performance.now();
    const { paths } = await runCall(s.request(testsStep({ timeoutSeconds: 3 }), exitWith(0)));
    const ms = performance.now() - started;
    console.log(`timeout: ${Math.round(ms)} ms`);
    expect(ms).toBeLessThan(5500);
    expect(readBack(paths.result)).toMatchObject({
      outcome: 'error',
      output: null,
      errors: [{ reason: 'timeout', message: 'timed out after 3s' }],
      exit: { code: null, signal: 'SIGTERM' },
    });
  });
});

test("a stage with no bindings records the golden result's env keys, in the same order", async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    s.run(`echo "<testsuites/>" > "$STAGE_OUT/junit.xml"\nprintf '${REPORT}\\n' true 0`);
    const plain = script('tests', { run: './run.sh', produces: { 'junit.xml': 'file' }, output: TestReport });
    const result = readBack((await runCall(s.request(plain))).paths.result);
    const goldenEnv = JSON.parse(readFileSync(join(golden, '03-tests', 'call-2', 'result.json'), 'utf8')).env;
    expect(Object.keys(result.env as object)).toEqual(Object.keys(goldenEnv));
    expect(result.env).toMatchObject({ STAGE_IN: `.sail-runs/${RUN_ID}/00-tests/call-1/in`, WORKSPACE: '.' });
    expect(result.consumed).toEqual({});
  });
});

test("a script step sees TMPDIR, TMP and TEMP as the try's empty tmp/ beside out/, makes a file there with mktemp, and its result and script:exec name them", async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    s.run(
      `ls -A "$TMPDIR" | wc -l | tr -d ' ' > "$STAGE_OUT/before.txt"\nf=$(mktemp "$TMPDIR/f.XXXXXX")\necho ok > "$f"\nprintf '%s|%s|%s|%s\\n' "$TMPDIR" "$TMP" "$TEMP" "$f" > "$STAGE_OUT/seen.txt"\n${PASSES}`,
    );
    const { events, emit } = collect();
    const { paths } = await runCall({ ...s.request(plainStep()), emit });
    const tmp = join(repo.dir, '.sail-runs', RUN_ID, '00-tests', 'call-1', 'tmp');
    const seen = readFileSync(join(paths.out, 'seen.txt'), 'utf8').trim().split('|');
    expect(readFileSync(join(paths.out, 'before.txt'), 'utf8').trim()).toBe('0');
    const real = realpathSync(dirname(paths.out));
    expect(seen.slice(0, 3)).toEqual([`${real}/tmp`, `${real}/tmp`, `${real}/tmp`]);
    expect(paths.tmp).toBe(tmp);
    expect(seen[3]?.startsWith(`${seen[0]}/`)).toBe(true);
    const env = readBack(paths.result).env as Record<string, string>;
    const rel = `.sail-runs/${RUN_ID}/00-tests/call-1/tmp`;
    expect([env.TMPDIR, env.TMP, env.TEMP]).toEqual([rel, rel, rel]);
    expect((events.find((event) => event.type === 'script:exec') as { envKeys: string[] }).envKeys).toEqual(
      expect.arrayContaining(['TMPDIR', 'TMP', 'TEMP']),
    );
  });
});

test("a script try's bare mktemp lands in tmp/, which is removed when the try ends", async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    s.run(`f=$(mktemp)\nd=$(mktemp -d)\nprintf '%s\\n%s\\n' "$f" "$d" > "$STAGE_OUT/seen.txt"\n${PASSES}`);
    const { paths } = await runCall(s.request(plainStep()));
    expect(readBack(paths.result).outcome).toBe('passed');
    const real = realpathSync(dirname(paths.out));
    const seen = readFileSync(join(paths.out, 'seen.txt'), 'utf8').trim().split('\n');
    expect(seen.map((path) => dirname(path))).toEqual([`${real}/tmp`, `${real}/tmp`]);
    expect(existsSync(paths.tmp)).toBe(false);
  });
});

test('after a script step ends passed, failed or timed out, its tmp/ is gone and its out/ stays', async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    const ends: unknown[] = [];
    for (const [body, step] of [
      [`touch "$TMPDIR/x"\n${PASSES}`, plainStep()],
      [`touch "$TMPDIR/x"\nexit 1`, plainStep()],
      [`touch "$TMPDIR/x"\nexec sleep 5`, plainStep({ timeoutSeconds: 1 })],
    ] as const) {
      s.run(body);
      const call = ends.length + 1;
      const { paths } = await runCall({ ...s.request(step), call });
      ends.push([existsSync(paths.tmp), existsSync(paths.out)]);
    }
    expect(ends).toEqual([
      [false, true],
      [false, true],
      [false, true],
    ]);
  });
});

test('a later try writes into call-N/try-M/, and its script sees TRY as M', async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    s.run(`echo "<testsuites/>" > "$STAGE_OUT/junit.xml"\nprintf '${REPORT}\\n' true 0`);
    const plain = script('tests', { run: './run.sh', produces: { 'junit.xml': 'file' }, output: TestReport });
    const { paths } = await runCall({ ...s.request(plain), try: 2 });
    expect(paths.result).toBe(join(repo.dir, '.sail-runs', RUN_ID, '00-tests', 'call-1', 'try-2', 'result.json'));
    expect(readBack(paths.result)).toMatchObject({
      key: 'tests#1',
      outcome: 'passed',
      files: { 'junit.xml': { path: '00-tests/call-1/try-2/out/junit.xml' } },
      env: {
        TRY: '2',
        STAGE_IN: `.sail-runs/${RUN_ID}/00-tests/call-1/try-2/in`,
        STAGE_OUT: `.sail-runs/${RUN_ID}/00-tests/call-1/try-2/out`,
      },
    });
  });
});

const budget = { maxTurns: 1, maxUsd: 1, maxMinutes: 1 };
const permissions = { read: [], write: [], commands: [] };
const spec = agent('spec', { prompt: './prompt.md', output: z.object({}), permissions, budget });
const UNRESOLVED = "agent steps need a harness and a model, which weren't resolved";

test('an agent call with no harness and model resolved is refused, and gets no call directory; with them, its problems are its step and its bindings', async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    expect(callProblems(spec, {})).toEqual([UNRESOLVED]);
    await expect(runCall(s.request(spec))).rejects.toThrow(UNRESOLVED);
    expect(existsSync(join(repo.dir, '.sail-runs'))).toBe(false);

    const on = { harness: createFakeHarness({ script: {} }), model: 'claude-opus-5-5' };
    expect(callProblems(spec, {}, on)).toEqual([]);
    const reading = agent('spec', {
      prompt: './prompt.md',
      consumes: { brief: file('brief.md') },
      produces: { 'a/b.md': 'file' },
      output: z.object({}),
      permissions,
      budget,
    });
    expect(callProblems(reading, {}, on)).toEqual([
      "'a/b.md' can't be produced: it is not a plain file name",
      "'brief' is required",
    ]);
  });
});

test("callProblems lists the step's own problems, then its bindings'", () => {
  const step = script('tests', {
    run: './run.sh',
    consumes: { exit: value(z.number()) },
    output: TestReport,
    timeoutSeconds: 0,
  });
  expect(callProblems(step, { nope: { kind: 'value', value: 1, from: '--bind' } })).toEqual([
    'timeoutSeconds must be a positive number: 0',
    "'nope' is not a binding of this stage",
    "'exit' is required",
  ]);
});

const TS = '2026-09-28T09:00:00.000Z';
const sha256 = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex');

/** An emitter that keeps every event it is given. */
function collect(): { events: NewEvent[]; emit: Emit } {
  const events: NewEvent[] = [];
  return { events, emit: (event) => events.push(event) };
}

/** Checks each event against sail.event.v1, stamped as the bus would stamp it. */
function checkStamped(events: readonly NewEvent[]): void {
  const stamped = events.map((event, i) => ({ seq: i + 1, ts: TS, runId: RUN_ID, ...event }));
  expect(stamped.flatMap((event) => validateDocument('sail.event.v1', event)).map(formatIssue)).toEqual([]);
}

const types = (events: readonly NewEvent[]): string[] => events.map((event) => event.type);
const keys = (events: readonly NewEvent[]): unknown[] =>
  events.map((event) => ('key' in event ? event.key : undefined));

/** A tests step with no bindings. */
const plainStep = (options: { timeoutSeconds?: number } = {}) =>
  script('tests', { run: './run.sh', produces: { 'junit.xml': 'file' }, output: TestReport, ...options });

const PASSES = `echo "<testsuites/>" > "$STAGE_OUT/junit.xml"\nprintf '${REPORT}\\n' true 0`;
/** The preamble's names. The script kind adds one of its own after them, which test/kinds/script.test.ts holds. */
const ENV_KEYS = [
  'RUN_ID',
  'STAGE',
  'CALL',
  'TRY',
  'STAGE_IN',
  'STAGE_OUT',
  'WORKSPACE',
  'BRANCH',
  'SAIL_CONFIG',
  'TMPDIR',
  'TMP',
  'TEMP',
];

test('a passing call reports its events in order, each keyed by its call', async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    s.run(PASSES);
    const { events, emit } = collect();
    const { result, paths } = await runCall({ ...s.request(plainStep()), emit });
    console.log(types(events).join(' '));

    expect(types(events)).toEqual([
      'stage:start',
      'script:exec',
      'script:exit',
      'output:validated',
      'file:produced',
      'stage:end',
    ]);
    expect(keys(events)).toEqual(Array(6).fill('tests#1'));
    checkStamped(events);
    expect(events).toMatchObject([
      { stage: 'tests', call: 1, try: 1, kind: 'script', consumed: {} },
      { command: '.sail/stages/tests/run.sh', cwd: '.', envKeys: expect.arrayContaining(ENV_KEYS) },
      { code: 0, outcome: 'passed', durationMs: expect.any(Number), stdoutBytes: statSync(paths.stdout).size },
      {},
      { name: 'junit.xml', path: '00-tests/call-1/out/junit.xml', bytes: 14, sha256: sha256('<testsuites/>\n') },
      {
        stage: 'tests',
        call: 1,
        try: 1,
        outcome: 'passed',
        durationMs: result.durationMs,
        resultPath: '00-tests/call-1/result.json',
      },
    ]);
    expect(events[2]).not.toHaveProperty('signal');
    expect(events[5]).not.toHaveProperty('errors');
  });
});

test('each bound binding reports where it came from, in the order the stage declares them, and an unbound one nothing', async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    s.run(PASSES);
    const spec = join(repo.dir, 'spec.md');
    writeFileSync(spec, '# spec\n');
    const step = script('tests', {
      run: './run.sh',
      consumes: { spec: file('spec.md'), exit: value(z.number()), note: value(z.string()).optional() },
      produces: { 'junit.xml': 'file' },
      output: TestReport,
    });
    const supplied: Record<string, Supplied> = {
      exit: { kind: 'value', value: 0, from: '--bind' },
      spec: { kind: 'file', path: spec, from: '01-spec/call-1/out/spec.md' },
    };
    const { events, emit } = collect();
    await runCall({ ...s.request(step, supplied), emit });

    expect(types(events).slice(0, 4)).toEqual([
      'stage:start',
      'input:materialised',
      'input:materialised',
      'script:exec',
    ]);
    expect(events.slice(1, 3)).toEqual([
      { type: 'input:materialised', key: 'tests#1', binding: 'spec', from: '01-spec/call-1/out/spec.md' },
      { type: 'input:materialised', key: 'tests#1', binding: 'exit', from: '--bind' },
    ]);
    const [start] = events;
    if (start?.type !== 'stage:start') throw new Error('stage:start first');
    expect(start.consumed).toEqual({ spec: '01-spec/call-1/out/spec.md', exit: '--bind' });
    expect(start.consumed).not.toHaveProperty('note');
    checkStamped(events);
  });
});

test("an output that breaks its schema reports output:invalid with the contract's message, and stage:end its errors", async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    s.run(`echo "<testsuites/>" > "$STAGE_OUT/junit.xml"\necho '{"ok":true}'`);
    const { events, emit } = collect();
    const { result } = await runCall({ ...s.request(plainStep()), emit });
    const message = (result.errors as { message: string }[])[0]?.message ?? '';
    expect(message).toStartWith("the output doesn't match its schema:\n");

    expect(types(events)).toEqual([
      'stage:start',
      'script:exec',
      'script:exit',
      'output:invalid',
      'file:produced',
      'stage:end',
    ]);
    expect(events[3]).toEqual({ type: 'output:invalid', key: 'tests#1', message });
    expect(events[5]).toMatchObject({ outcome: 'error', errors: [{ reason: 'invalid_output', message }] });
    checkStamped(events);
  });
});

test('a timeout reports the signal and error:timeout, and nothing about output or files', async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    s.run('exec sleep 5');
    const { events, emit } = collect();
    await runCall({ ...s.request(plainStep({ timeoutSeconds: 1 })), emit });

    expect(types(events)).toEqual(['stage:start', 'script:exec', 'script:exit', 'error:timeout', 'stage:end']);
    expect(events[2]).toMatchObject({ type: 'script:exit', code: null, signal: 'SIGTERM' });
    expect(events[2]).not.toHaveProperty('outcome');
    expect(events[3]).toEqual({
      type: 'error:timeout',
      key: 'tests#1',
      message: 'timed out after 1s',
      timeoutSeconds: 1,
    });
    expect(events[4]).toMatchObject({
      outcome: 'error',
      errors: [{ reason: 'timeout', message: 'timed out after 1s' }],
    });
    checkStamped(events);
  });
});

test("a later try reports its try, under its call's key", async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    s.run(PASSES);
    const { events, emit } = collect();
    await runCall({ ...s.request(plainStep()), try: 2, emit });

    expect(keys(events)).toEqual(Array(6).fill('tests#1'));
    expect(events[0]).toMatchObject({ type: 'stage:start', try: 2 });
    expect(events.at(-1)).toMatchObject({ type: 'stage:end', try: 2, resultPath: '00-tests/call-1/try-2/result.json' });
  });
});

test('a call that crashes creating its directory has still reported its start', async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    s.run(PASSES);
    const request = s.request(plainStep());
    mkdirSync(join(request.runDir, '00-tests', 'call-1'), { recursive: true });
    const { events, emit } = collect();

    await expect(runCall({ ...request, emit })).rejects.toThrow('EEXIST');
    expect(types(events)).toEqual(['stage:start']);
    expect(keys(events)).toEqual(['tests#1']);
  });
});

// Agent calls: runCall() on the fake harness, which answers by try, so a script says what each try's session submits.

const MODEL = 'claude-opus-5-5';
const KEY = 'spec#1';
const SpecOutput = z.object({ summary: z.string() });
const SPEC = { summary: 'Add a --shout flag.' };
const NOT_A_STRING = '✖ Invalid input: expected string, received number\n  → at summary';
const NOT_PRODUCED = "'spec.md' was not produced in $STAGE_OUT";

interface SpecOptions {
  onInvalidOutput?: 'retry-once' | 'fail';
  prompt?: string;
  maxTurns?: number;
  resumePrompt?: string;
}

/** The `spec` step: it reads a brief, writes `spec.md` and submits a summary. */
const specStep = ({ maxTurns = 5, ...options }: SpecOptions = {}) =>
  agent('spec', {
    prompt: './prompt.md',
    consumes: { brief: file('brief.md') },
    produces: { 'spec.md': 'file' },
    output: SpecOutput,
    permissions: { read: ['**'], write: ['$STAGE_OUT/**'], commands: [] },
    budget: { maxTurns, maxUsd: 1, maxMinutes: 5 },
    ...options,
  });

type Submitted = Extract<ScriptedAnswer, { outcome: 'done' }>;

/** A session that submits `output` for `costUsd`, and writes `spec.md` unless `extra` says otherwise. */
const submits = (output: unknown, costUsd: number, extra: Partial<Submitted> = {}): ScriptedAnswer => ({
  outcome: 'done',
  output,
  files: { 'spec.md': '# Spec\n' },
  usage: { costUsd },
  ...extra,
});

/** The fake harness answering `spec`'s tries with `answers` in order, keeping each request. */
const fake = (answers: ScriptedAnswer[], hooks?: Parameters<typeof recording>[1]) =>
  recording(createFakeHarness({ script: { spec: answers } }), hooks);

interface SpecStage {
  runDir: string;
  /** `01-spec/call-<call>/`, or its `try-<n>/` from the second try on. */
  dir(tryNumber?: number, call?: number): string;
  /** The request of `spec#1` on `harness`, starting at the call's next try as the runtime does. */
  request(definition: StageDefinition, harness: Harness, extra?: Partial<CallRequest>): CallRequest;
}

/** `.sail/stages/spec/` in the repository, with its prompt and a brief to bind, and a run directory. */
function specStage(repo: TempRepo): SpecStage {
  const stageDir = join(repo.dir, '.sail', 'stages', 'spec');
  mkdirSync(stageDir, { recursive: true });
  writeFileSync(join(stageDir, 'prompt.md'), 'Write the spec from {{brief}}.\n');
  writeFileSync(join(stageDir, 'unknown.md'), 'Write the spec for {{ticket.key}}.\n');
  mkdirSync(join(repo.dir, 'docs'));
  writeFileSync(join(repo.dir, 'docs', 'brief.md'), '# Brief\n');
  const runDir = join(repo.dir, '.sail-runs', RUN_ID);
  return {
    runDir,
    dir: (tryNumber = 1, call = 1) => callPaths(runDir, 1, 'spec', call, tryNumber).dir,
    request: (definition, harness, extra = {}) => ({
      runDir,
      runId: RUN_ID,
      stageIndex: 1,
      call: 1,
      try: nextTry(runDir, 1, 'spec', extra.call ?? 1),
      definition,
      stageFile: join(stageDir, 'stage.ts'),
      workspace: repo.dir,
      root: repo.dir,
      branch: 'sail/FAKE-1',
      config: join(repo.dir, '.sail', 'project.yaml'),
      supplied: { brief: { kind: 'file', path: join(repo.dir, 'docs', 'brief.md'), from: 'docs/brief.md' } },
      agent: { harness, model: MODEL, conventions: [] },
      ...extra,
    }),
  };
}

/** The text at `path`, or null when nothing is there. */
const textAt = (path: string): string | null => (existsSync(path) ? readFileSync(path, 'utf8') : null);

const errorsOf = (result: Record<string, unknown>): ContractError[] => (result.errors ?? []) as ContractError[];

/** A result's outcome and its place among its call's tries. */
const placeOf = (result: Record<string, unknown>) => ({
  outcome: result.outcome,
  try: result.try,
  validationTry: result.validationTry,
  validationFailed: result.validationFailed,
});

/** A result as its `result.json` holds it. */
const written = (result: Record<string, unknown>): unknown => JSON.parse(JSON.stringify(result));

/** Each `stage:start` and `stage:end`, as `start <try>` and `end <try> <outcome>`. */
const stageEvents = (events: readonly NewEvent[]): string[] =>
  events.flatMap((event) => {
    if (event.type === 'stage:start') return [`start ${event.try}`];
    return event.type === 'stage:end' ? [`end ${event.try} ${event.outcome}`] : [];
  });

/** The run's events file as its bus: an event emitted is appended, numbered on from what the file holds. */
function stream(runDir: string): Emit {
  mkdirSync(runDir, { recursive: true });
  if (!existsSync(join(runDir, EVENTS_FILE))) createEventsFile(runDir);
  const firstSeq = nextSeq(runDir);
  if (typeof firstSeq !== 'number') throw new Error(firstSeq.refused);
  return createBus({ runId: RUN_ID, firstSeq, consumers: [ndjsonConsumer(runDir)] }).emit;
}

/** Cuts the events file after its last event `last` accepts: what a crash leaves of a file that is never synced. */
function cutEventsAfter(runDir: string, last: (event: SailEvent) => boolean): void {
  const path = join(runDir, EVENTS_FILE);
  const lines = readFileSync(path, 'utf8').trimEnd().split('\n');
  const index = lines.findLastIndex((line) => last(JSON.parse(line) as SailEvent));
  if (index < 0) throw new Error('the events file holds no event to cut after');
  writeFileSync(
    path,
    lines
      .slice(0, index + 1)
      .map((line) => `${line}\n`)
      .join(''),
  );
}

/** Every session end among `events`. */
const sessionEnds = (events: readonly SailEvent[]) =>
  events.flatMap((event) => (event.type === 'harness:session_end' ? [event] : []));

test('invalid output is corrected once: a second try in try-2/, with bindings of its own and the messages of the first in its prompt, ends the call done', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const draft = submits({ summary: 3 }, 0.125, { files: { 'spec.md': '# Draft\n' } });
    const harness = fake([draft, submits(SPEC, 0.25)]);
    const { events, emit } = collect();
    const { result, paths } = await runCall(s.request(specStep(), harness, { emit }));

    const sent = harness.requests.map(({ try: n, env }) => [n, env.TRY, env.STAGE_OUT, env.STAGE_IN, env.INPUT_BRIEF]);
    expect(sent).toEqual([
      [1, '1', join(s.dir(1), 'out'), join(s.dir(1), 'in'), join(s.dir(1), 'in', 'brief.md')],
      [2, '2', join(s.dir(2), 'out'), join(s.dir(2), 'in'), join(s.dir(2), 'in', 'brief.md')],
    ]);
    expect(paths).toEqual(callPaths(s.runDir, 1, 'spec', 1, 2));
    const first = readBack(join(s.dir(1), 'result.json'));
    const second = readBack(paths.result);
    const feedback = errorsOf(first)[0]?.message ?? '';
    expect(errorsOf(first)).toEqual([{ reason: 'invalid_output', message: expect.stringContaining(NOT_A_STRING) }]);
    expect([placeOf(first), placeOf(second)]).toEqual([
      { outcome: 'error', try: 1, validationTry: 1, validationFailed: true },
      { outcome: 'done', try: 2, validationTry: 2, validationFailed: false },
    ]);
    expect({ output: second.output, errors: second.errors, usage: [first.usage, second.usage] }).toEqual({
      output: SPEC,
      errors: undefined,
      usage: [{ costUsd: 0.125 }, { costUsd: 0.25 }],
    });
    expect(written(result)).toEqual(second);
    expect(second.files).toMatchObject({ 'spec.md': { path: '01-spec/call-1/try-2/out/spec.md' } });

    // Each try keeps the prompt its session was sent, and only the second holds the first's messages.
    const [one = '', two = ''] = harness.requests.map((request) => request.prompt);
    expect([textAt(join(s.dir(1), 'prompt.md')), textAt(join(s.dir(2), 'prompt.md'))]).toEqual([one, two]);
    expect(one).toStartWith(`Write the spec from ${join(s.dir(1), 'in', 'brief.md')}.\n`);
    expect(two).toStartWith(`Write the spec from ${join(s.dir(2), 'in', 'brief.md')}.\n`);
    expect([one.includes(feedback), two.includes(feedback)]).toEqual([false, true]);
    expect([one.includes(FEEDBACK_SOURCE), two.includes(`<untrusted-input source="${FEEDBACK_SOURCE}">\n`)]).toEqual([
      false,
      true,
    ]);
    const rendered = events.flatMap((event) => (event.type === 'prompt:rendered' ? [event.untrusted] : []));
    expect(rendered).toHaveLength(2);
    expect(rendered[1]).toBe((rendered[0] ?? 0) + 1);
    // What the first try left stays as it left it.
    expect([textAt(join(s.dir(1), 'out', 'spec.md')), textAt(join(s.dir(2), 'out', 'spec.md'))]).toEqual([
      '# Draft\n',
      '# Spec\n',
    ]);
    expect(stageEvents(events)).toEqual(['start 1', 'end 1 error', 'start 2', 'end 2 done']);
    const session = ['prompt:rendered', 'harness:session_start', 'usage:update', 'harness:session_end'];
    expect(types(events)).toEqual([
      ...['stage:start', 'input:materialised', ...session, 'output:invalid', 'file:produced', 'stage:end'],
      ...['stage:start', 'input:materialised', ...session, 'output:validated', 'file:produced', 'stage:end'],
    ]);
    // A try starts as the golden run's agent calls do: with the model, permissions and budget it runs on.
    const { permissions: allowed, budget: limits } = specStep();
    expect(events[0]).toEqual({
      type: 'stage:start',
      key: KEY,
      stage: 'spec',
      call: 1,
      try: 1,
      kind: 'agent',
      model: MODEL,
      consumed: { brief: 'docs/brief.md' },
      permissions: allowed,
      budget: limits,
    });
    expect(keys(events)).toEqual(Array(events.length).fill(KEY));
    checkStamped(events);
  });
});

test('invalid output twice ends the call in error on its second try, listing the problems of both tries in order, each once', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const harness = recording(
      createFakeHarness({
        script: {
          spec: [submits({ summary: 3 }, 0.125), submits({ summary: null }, 0.25), submits(SPEC, 0.5)],
          'spec#2': [submits({ summary: 3 }, 0.125)],
        },
      }),
    );
    const { events, emit } = collect();
    const { result, paths } = await runCall(s.request(specStep(), harness, { emit }));

    expect(harness.requests.map((request) => request.try)).toEqual([1, 2]);
    expect(paths.dir).toBe(s.dir(2));
    const [first] = errorsOf(readBack(join(s.dir(1), 'result.json')));
    const final = readBack(paths.result);
    expect(placeOf(final)).toEqual({ outcome: 'error', try: 2, validationTry: 2, validationFailed: true });
    expect(errorsOf(final).map((error) => error.reason)).toEqual(['invalid_output', 'invalid_output']);
    expect(errorsOf(final)[0]).toEqual(first as ContractError);
    expect(first?.message).toContain('expected string, received number');
    expect(errorsOf(final)[1]?.message).toContain('expected string, received null');
    expect(written(result)).toEqual(final);
    expect(events.at(-1)).toMatchObject({ type: 'stage:end', try: 2, outcome: 'error', errors: errorsOf(final) });
    expect(existsSync(s.dir(3))).toBe(false);

    // The same problem from both tries is listed once.
    const again = await runCall(s.request(specStep(), harness, { call: 2 }));
    expect(harness.requests).toHaveLength(4);
    const repeated = errorsOf(readBack(join(s.dir(1, 2), 'result.json')));
    expect(repeated).toHaveLength(1);
    expect(errorsOf(readBack(again.paths.result))).toEqual(repeated);
  });
});

test('onInvalidOutput fail ends the call in error after one session, with one result', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const harness = fake([submits({ summary: 3 }, 0.125), submits(SPEC, 0.25)]);
    const { paths } = await runCall(s.request(specStep({ onInvalidOutput: 'fail' }), harness));

    expect(harness.requests).toHaveLength(1);
    expect(paths.dir).toBe(s.dir(1));
    const result = readBack(paths.result);
    expect(placeOf(result)).toEqual({ outcome: 'error', try: 1, validationTry: 1, validationFailed: true });
    expect(errorsOf(result)).toEqual([{ reason: 'invalid_output', message: expect.stringContaining(NOT_A_STRING) }]);
    expect(existsSync(s.dir(2))).toBe(false);
  });
});

test('a declared file left out is corrected as invalid output is, and the second try is told which file', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const harness = fake([submits(SPEC, 0.125, { files: {} }), submits(SPEC, 0.25)]);
    const { paths } = await runCall(s.request(specStep(), harness));

    expect(harness.requests.map((request) => request.try)).toEqual([1, 2]);
    const first = readBack(join(s.dir(1), 'result.json'));
    expect(errorsOf(first)).toEqual([{ reason: 'missing_file', message: NOT_PRODUCED }]);
    expect(placeOf(first)).toEqual({ outcome: 'error', try: 1, validationTry: 1, validationFailed: true });
    expect(harness.requests[1]?.prompt).toContain(NOT_PRODUCED);
    expect(placeOf(readBack(paths.result))).toEqual({
      outcome: 'done',
      try: 2,
      validationTry: 2,
      validationFailed: false,
    });
  });
});

test('on claude-code, output that fails its schema twice ends the call in error on try 2, never done, and output corrected on try 2 ends it done', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const claudeCode = (outputs: unknown[]) =>
      createClaudeCodeHarness({ env: {}, query: scriptedQuery(outputs.map((output) => specSession(output))) });
    const twice = await runCall(s.request(specStep(), claudeCode([{ summary: 3 }, { summary: null }])));
    const corrected = await runCall(s.request(specStep(), claudeCode([{ summary: 3 }, SPEC]), { call: 2 }));
    const [failed, fixed] = [readBack(twice.paths.result), readBack(corrected.paths.result)];
    expect([placeOf(failed), placeOf(fixed)]).toEqual([
      { outcome: 'error', try: 2, validationTry: 2, validationFailed: true },
      { outcome: 'done', try: 2, validationTry: 2, validationFailed: false },
    ]);
    expect({
      errors: errorsOf(failed).map((error) => error.reason),
      output: fixed.output,
      adapter: (fixed.harness as { adapter?: string }).adapter,
    }).toEqual({ errors: ['invalid_output', 'invalid_output'], output: SPEC, adapter: 'claude-code' });
  });
});

test('a session that fails, one out of turns and a prompt that cannot be rendered are not corrected: one result each, and no second try', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const harness = recording(
      createFakeHarness({
        script: {
          'spec#1': [{ outcome: 'error', message: 'model overloaded' }, submits(SPEC, 0.25)],
          'spec#2': [submits(SPEC, 0.5, { turns: 8 }), submits(SPEC, 0.25)],
          'spec#3': [submits(SPEC, 0.25)],
        },
      }),
    );
    const steps = [specStep(), specStep({ maxTurns: 4 }), specStep({ prompt: './unknown.md' })];
    const dirs: string[] = [];
    for (const [index, step] of steps.entries()) {
      dirs.push((await runCall(s.request(step, harness, { call: index + 1 }))).paths.dir);
    }

    // The third call never reached a session.
    expect(harness.requests.map(({ key, try: n }) => [key, n])).toEqual([
      ['spec#1', 1],
      ['spec#2', 1],
    ]);
    expect(dirs).toEqual([s.dir(1, 1), s.dir(1, 2), s.dir(1, 3)]);
    const results = dirs.map((dir) => readBack(join(dir, 'result.json')));
    expect(results.map(errorsOf)).toEqual([
      [{ reason: 'harness', message: 'model overloaded' }],
      [{ reason: 'budget_exceeded', message: 'budget exceeded: maxTurns 4' }],
      [
        {
          reason: 'not_started',
          message: expect.stringContaining('.sail/stages/spec/unknown.md: line 1: unknown path `ticket.key`'),
        },
      ],
    ]);
    expect(results.map(placeOf)).toEqual(
      Array(3).fill({ outcome: 'error', try: 1, validationTry: 1, validationFailed: false }),
    );
    expect(results.map((result) => result.usage)).toEqual([{ costUsd: 0 }, { costUsd: 0.25 }, { costUsd: 0 }]);
    expect([1, 2, 3].map((call) => existsSync(s.dir(2, call)))).toEqual([false, false, false]);
  });
});

test('no corrective try starts once the call is aborted: after a try that ended invalid, and during a session', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const stopped = new AbortController();
    const harness = fake([submits({ summary: 3 }, 0.125), submits(SPEC, 0.25)], { after: () => stopped.abort() });
    const invalid = await runCall(s.request(specStep(), harness, { signal: stopped.signal }));

    expect(harness.requests).toHaveLength(1);
    expect(invalid.paths.dir).toBe(s.dir(1));
    // Its output was checked before the abort was seen, so the try keeps its place: a resume corrects it.
    expect(placeOf(readBack(invalid.paths.result))).toEqual({
      outcome: 'error',
      try: 1,
      validationTry: 1,
      validationFailed: true,
    });
    expect(existsSync(s.dir(2))).toBe(false);

    const cut = new AbortController();
    const slow = recording(
      createFakeHarness({ script: { 'spec#2': [submits({ summary: 3 }, 0.125, { delayMs: 10_000 })] } }),
      { before: () => void setTimeout(() => cut.abort(), 20) },
    );
    const started = Date.now();
    const during = await runCall(s.request(specStep(), slow, { call: 2, signal: cut.signal }));
    expect(slow.requests).toHaveLength(1);
    const result = readBack(during.paths.result);
    expect(errorsOf(result)).toEqual([{ reason: 'harness', message: 'aborted' }]);
    expect(placeOf(result)).toEqual({ outcome: 'error', try: 1, validationTry: 1, validationFailed: false });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(existsSync(s.dir(2, 2))).toBe(false);
  });
});

test('a call resumed after an invalid try and an interrupted correction keeps its one correction: the next try is its second validation, told the original problems, and its failure is final', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const answers = [
      submits({ summary: 3 }, 0.125),
      submits(SPEC, 0.25, { delayMs: 10_000 }),
      submits({ summary: null }, 0.5),
      submits(SPEC, 1),
    ];
    const stopped = new AbortController();
    const interrupted = fake(answers, {
      before: (_, earlier) => void (earlier === 1 && setTimeout(() => stopped.abort(), 20)),
    });
    await runCall(s.request(specStep(), interrupted, { signal: stopped.signal }));

    expect(interrupted.requests.map((request) => request.try)).toEqual([1, 2]);
    const one = readBack(join(s.dir(1), 'result.json'));
    const two = readBack(join(s.dir(2), 'result.json'));
    expect([placeOf(one), placeOf(two)]).toEqual([
      { outcome: 'error', try: 1, validationTry: 1, validationFailed: true },
      { outcome: 'error', try: 2, validationTry: 2, validationFailed: false },
    ]);
    const original = errorsOf(one)[0] as ContractError;
    expect(original.message).toContain(NOT_A_STRING);
    // The interrupted try says what it was correcting, then how it ended.
    expect(errorsOf(two)).toEqual([original, { reason: 'harness', message: 'aborted' }]);

    const resumed = fake(answers);
    const second = await runCall(s.request(specStep(), resumed));
    expect(resumed.requests.map((request) => request.try)).toEqual([3]);
    const prompt = resumed.requests[0]?.prompt ?? '';
    expect([prompt.includes(original.message), prompt.includes('aborted')]).toEqual([true, false]);
    expect(second.paths.dir).toBe(s.dir(3));
    const three = readBack(second.paths.result);
    expect(placeOf(three)).toEqual({ outcome: 'error', try: 3, validationTry: 2, validationFailed: true });
    expect(errorsOf(three)).toEqual([
      original,
      { reason: 'invalid_output', message: expect.stringContaining('expected string, received null') },
    ]);

    // Its second failure awaits only the journal: another resume runs nothing, and returns it as it is.
    const again = fake(answers);
    const third = await runCall(s.request(specStep(), again));
    expect(again.requests).toEqual([]);
    expect(third.paths.dir).toBe(s.dir(3));
    expect(written(third.result)).toEqual(readBack(join(s.dir(3), 'result.json')));
    expect(existsSync(s.dir(4))).toBe(false);
  });
});

test('an interruption before any output was checked does not use the correction', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const answers = [
      submits({ summary: 3 }, 0.125, { delayMs: 10_000 }),
      submits({ summary: 3 }, 0.25),
      submits(SPEC, 0.5),
    ];
    const stopped = new AbortController();
    const interrupted = fake(answers, { before: () => void setTimeout(() => stopped.abort(), 20) });
    await runCall(s.request(specStep(), interrupted, { signal: stopped.signal }));

    expect(interrupted.requests.map((request) => request.try)).toEqual([1]);
    const one = readBack(join(s.dir(1), 'result.json'));
    expect(placeOf(one)).toEqual({ outcome: 'error', try: 1, validationTry: 1, validationFailed: false });
    expect(errorsOf(one)).toEqual([{ reason: 'harness', message: 'aborted' }]);

    const resumed = fake(answers);
    const { paths } = await runCall(s.request(specStep(), resumed));
    expect(resumed.requests.map((request) => request.try)).toEqual([2, 3]);
    expect([placeOf(readBack(join(s.dir(2), 'result.json'))), placeOf(readBack(paths.result))]).toEqual([
      { outcome: 'error', try: 2, validationTry: 1, validationFailed: true },
      { outcome: 'done', try: 3, validationTry: 2, validationFailed: false },
    ]);
    expect(paths.dir).toBe(s.dir(3));
    const [second = '', third = ''] = resumed.requests.map((request) => request.prompt);
    expect([second.includes(NOT_A_STRING), third.includes(NOT_A_STRING)]).toEqual([false, true]);
  });
});

test('a prior result that cannot be read fails the resumed call, naming it, and no session starts', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const answers = [submits({ summary: 3 }, 0.125), submits(SPEC, 0.25)];
    const stopped = new AbortController();
    const first = fake(answers, { after: () => stopped.abort() });
    await runCall(s.request(specStep(), first, { signal: stopped.signal }));
    expect(first.requests).toHaveLength(1);

    // A torn result: its try may have used the correction, and nothing left says so.
    writeFileSync(join(s.dir(1), 'result.json'), '{\n  "schema": "sail.result.v1",\n  "outco');
    const resumed = fake(answers);
    await expect(runCall(s.request(specStep(), resumed))).rejects.toThrow('01-spec/call-1/result.json');
    expect(resumed.requests).toEqual([]);
    expect(existsSync(s.dir(2))).toBe(false);
  });
});

test('the directory and the result of a try are synced to disk before the next session starts', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    // Every fsync, by the path its descriptor was opened on, and every rename: a file written under another name and
    // renamed is synced under the first. `ops` holds them in order, with every directory made.
    const synced: string[] = [];
    const renamed: [string, string][] = [];
    const ops: string[] = [];
    const opened = new Map<number, string>();
    const real = { open: fs.openSync, fsync: fs.fsyncSync, rename: fs.renameSync, mkdir: fs.mkdirSync };
    const spies = [
      spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => {
        const fd = real.open(...args);
        opened.set(fd, String(args[0]));
        return fd;
      }),
      spyOn(fs, 'fsyncSync').mockImplementation((fd: number) => {
        synced.push(opened.get(fd) ?? '');
        ops.push(`sync ${opened.get(fd) ?? ''}`);
        real.fsync(fd);
      }),
      spyOn(fs, 'renameSync').mockImplementation((from: fs.PathLike, to: fs.PathLike) => {
        renamed.push([String(from), String(to)]);
        ops.push(`rename ${String(to)}`);
        real.rename(from, to);
      }),
      spyOn(fs, 'mkdirSync').mockImplementation(((path: fs.PathLike, options?: fs.MakeDirectoryOptions) => {
        ops.push(`mkdir ${String(path)}`);
        return real.mkdir(path, options);
      }) as typeof fs.mkdirSync),
    ];
    /** Whether `path`'s bytes were synced, under its own name or the one it was renamed from. */
    const durable = (path: string): boolean =>
      synced.includes(path) || renamed.some(([from, to]) => to === path && synced.includes(from));
    /** Whether `dir` was synced after `op` made or renamed an entry in it: until then, a crash can lose the entry. */
    const syncedAfter = (op: string, dir: string): boolean => {
      const at = ops.indexOf(op);
      return at >= 0 && ops.indexOf(`sync ${dir}`, at + 1) > at;
    };
    const stageDir = dirname(s.dir(1));
    const results = [join(s.dir(1), 'result.json'), join(s.dir(2), 'result.json')];

    let atSecond: Record<string, unknown> | undefined;
    const harness = fake([submits({ summary: 3 }, 0.125), submits(SPEC, 0.25)], {
      before: (_, earlier) => {
        if (earlier !== 1) return;
        atSecond = {
          text: textAt(results[0] ?? ''),
          result: durable(results[0] ?? ''),
          // Each entry on the way to the result: the stage's in the run directory, call-1/'s in its stage's, and the
          // result's own in call-1/, synced once the result has its name.
          stage: syncedAfter(`mkdir ${stageDir}`, s.runDir),
          call: syncedAfter(`mkdir ${s.dir(1)}`, stageDir),
          entry: syncedAfter(`rename ${results[0]}`, s.dir(1)),
        };
      },
    });
    let atEnd: Record<string, boolean> = {};
    try {
      await runCall(s.request(specStep(), harness));
      atEnd = {
        result: durable(results[1] ?? ''),
        // try-2/'s entry is in call-1/, which was last synced before the try existed.
        try: syncedAfter(`mkdir ${s.dir(2)}`, s.dir(1)),
        entry: syncedAfter(`rename ${results[1]}`, s.dir(2)),
      };
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(harness.requests).toHaveLength(2);
    const { text, ...first } = atSecond ?? {};
    expect(JSON.parse(String(text ?? '{}'))).toMatchObject({ outcome: 'error', try: 1, validationFailed: true });
    expect({ atSecond: first, atEnd }).toEqual({
      atSecond: { result: true, stage: true, call: true, entry: true },
      atEnd: { result: true, try: true, entry: true },
    });
  });
});

test('a result whose stage:end was lost is ended once when the call is recovered, with no session and no usage counted again', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const answers = [submits({ summary: 3 }, 0.125), submits({ summary: null }, 0.25)];
    const emit = stream(s.runDir);
    emit(runStart());
    const first = fake(answers);
    await runCall(s.request(specStep(), first, { emit }));
    expect(first.requests).toHaveLength(2);

    // A crash between result.json and its stage:end: the result is on disk, and the events stop short of the event.
    const whole = readEvents(s.runDir);
    expect(whole.at(-1)).toMatchObject({ type: 'stage:end', try: 2 });
    cutEventsAfter(s.runDir, (event) => event.seq === whole.length - 1);
    const final = readBack(join(s.dir(2), 'result.json'));

    const recovered = fake(answers);
    const second = await runCall(s.request(specStep(), recovered, { emit: stream(s.runDir) }));
    expect(recovered.requests).toEqual([]);
    expect(second.paths.dir).toBe(s.dir(2));
    expect(readEvents(s.runDir).slice(whole.length - 1)).toEqual([
      expect.objectContaining({
        type: 'stage:end',
        key: KEY,
        try: 2,
        outcome: 'error',
        resultPath: '01-spec/call-1/try-2/result.json',
        errors: errorsOf(final),
      }),
    ]);

    await runCall(s.request(specStep(), recovered, { emit: stream(s.runDir) }));
    const events = readEvents(s.runDir);
    expect([events.length, recovered.requests.length]).toEqual([whole.length, 0]);
    const summary = summarize(events);
    expect(summary?.calls.map((call) => [call.key, call.outcome])).toEqual([[KEY, 'error']]);
    expect(summary?.totals.usage).toEqual({ costUsd: 0.375 });
  });
});

test('a session a killed process left open is ended once when its call is recovered, with the last usage it had reported', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const emit = stream(s.runDir);
    const tokens = (input: number, output: number) => ({ input, cacheRead: 0, cacheWrite: 0, output });
    // What a kill leaves of a try: its directory, a session that started and reported two turns, and no result.
    const left: NewEvent[] = [
      runStart(),
      { type: 'stage:start', key: KEY, stage: 'spec', call: 1, try: 1, kind: 'agent', consumed: {} },
      { type: 'harness:session_start', key: KEY, adapter: 'fake', sessionId: 'fake-session-spec-1', model: MODEL },
      { type: 'usage:update', key: KEY, turn: 1, tokens: tokens(100, 20), costUsdSoFar: 0.25 },
      { type: 'usage:update', key: KEY, turn: 2, tokens: tokens(200, 40), costUsdSoFar: 0.5 },
    ];
    for (const event of left) emit(event);
    mkdirSync(join(s.dir(1), 'in'), { recursive: true });

    const harness = fake([submits(SPEC, 1), submits(SPEC, 0.125)]);
    const { paths } = await runCall(s.request(specStep(), harness, { emit: stream(s.runDir) }));
    expect(harness.requests.map((request) => request.try)).toEqual([2]);
    // The kill used none of the correction: nothing the session submitted was ever checked.
    expect(placeOf(readBack(paths.result))).toEqual({
      outcome: 'done',
      try: 2,
      validationTry: 1,
      validationFailed: false,
    });

    const events = readEvents(s.runDir);
    const sessions = events.flatMap((event) => {
      if (event.type === 'harness:session_start') return [`start ${event.sessionId}`];
      return event.type === 'harness:session_end' ? [`end ${event.sessionId}`] : [];
    });
    expect(sessions).toEqual([
      'start fake-session-spec-1',
      'end fake-session-spec-1',
      'start fake-session-spec-1-try-2',
      'end fake-session-spec-1-try-2',
    ]);
    expect(sessionEnds(events)[0]).toMatchObject({
      key: KEY,
      outcome: 'error',
      reason: 'interrupted',
      turns: 2,
      toolCalls: 0,
      denials: 0,
      usage: { inputTokens: 200, outputTokens: 40, costUsd: 0.5 },
    });
    expect(summarize(events)?.totals.usage).toMatchObject({ inputTokens: 200, outputTokens: 40, costUsd: 0.625 });
  });
});

test('a session whose end the events file lost is ended from its durable result, once, however often the call is recovered', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const answers = [submits({ summary: 3 }, 0.125), submits({ summary: null }, 0.25)];
    const emit = stream(s.runDir);
    emit(runStart());
    const first = fake(answers);
    await runCall(s.request(specStep(), first, { emit }));
    expect(first.requests).toHaveLength(2);

    // A power loss once the second session had started: its result reached the disk, and the tail of the events didn't.
    cutEventsAfter(s.runDir, (event) => event.type === 'harness:session_start');
    const kept = readEvents(s.runDir).length;
    expect(sessionEnds(readEvents(s.runDir))).toHaveLength(1);

    const recovered = fake(answers);
    const second = await runCall(s.request(specStep(), recovered, { emit: stream(s.runDir) }));
    expect(recovered.requests).toEqual([]);
    expect(second.paths.dir).toBe(s.dir(2));
    const appended = readEvents(s.runDir).slice(kept);
    expect(appended.map((event) => event.type).sort()).toEqual(['harness:session_end', 'stage:end']);
    expect(sessionEnds(appended)).toEqual([
      expect.objectContaining({
        key: KEY,
        sessionId: 'fake-session-spec-1-try-2',
        turns: 1,
        toolCalls: 0,
        denials: 0,
        usage: { costUsd: 0.25 },
      }),
    ]);

    await runCall(s.request(specStep(), recovered, { emit: stream(s.runDir) }));
    const events = readEvents(s.runDir);
    expect([events.length, recovered.requests.length]).toEqual([kept + 2, 0]);
    const summary = summarize(events);
    expect(summary?.calls.map((call) => [call.key, call.outcome])).toEqual([[KEY, 'error']]);
    expect(summary?.totals.usage).toEqual({ costUsd: 0.375 });
  });
});

/** A try said whole from its result: its start, the end of its session, and its own. */
const WHOLE: SailEvent['type'][] = ['stage:start', 'harness:session_end', 'stage:end'];

test.each<[string, (event: SailEvent) => boolean, SailEvent['type'][]]>([
  ["the first session's start", (event) => event.type === 'harness:session_start', WHOLE.slice(1)],
  ["the first try's start", (event) => event.type === 'stage:start', WHOLE.slice(1)],
  ["the run's start", (event) => event.type === 'run:start', WHOLE],
])(
  'tries whose events were lost after %s are said from their durable results, each once, and every session is counted',
  async (_, last, first) => {
    await withTempRepo(async (repo) => {
      const s = specStage(repo);
      const answers = [submits({ summary: 3 }, 0.125), submits({ summary: null }, 0.25)];
      const emit = stream(s.runDir);
      emit(runStart());
      const ran = fake(answers);
      await runCall(s.request(specStep(), ran, { emit }));
      expect(ran.requests).toHaveLength(2);
      const live = readEvents(s.runDir).filter((event) => event.type === 'stage:start');

      // A power loss took the events' tail, and with it all of the second try: both results had reached the disk.
      const cut = readEvents(s.runDir).findIndex(last);
      expect(cut).toBeGreaterThanOrEqual(0);
      cutEventsAfter(s.runDir, (event) => event.seq === cut + 1);
      const kept = readEvents(s.runDir).length;

      const recovered = fake(answers);
      const second = await runCall(s.request(specStep(), recovered, { emit: stream(s.runDir) }));
      expect(recovered.requests).toEqual([]);
      expect(second.paths.dir).toBe(s.dir(2));
      const appended = readEvents(s.runDir).slice(kept);
      expect(appended.map((event) => event.type)).toEqual([...first, ...WHOLE]);
      expect(stageEvents(appended).slice(-3)).toEqual(['end 1 error', 'start 2', 'end 2 error']);
      expect(sessionEnds(appended).map((end) => [end.sessionId, end.turns, end.usage])).toEqual([
        ['fake-session-spec-1', 1, { costUsd: 0.125 }],
        ['fake-session-spec-1-try-2', 1, { costUsd: 0.25 }],
      ]);
      // A start said again is the one the try gave: what it ran on, and what it consumed.
      const said = appended.filter((event) => event.type === 'stage:start');
      const payload = ({ seq: _seq, ts: _ts, ...rest }: SailEvent) => rest;
      expect(said.map(payload)).toEqual(live.slice(-said.length).map(payload));

      await runCall(s.request(specStep(), recovered, { emit: stream(s.runDir) }));
      const events = readEvents(s.runDir);
      expect([events.length, recovered.requests.length]).toEqual([kept + appended.length, 0]);
      const summary = summarize(events);
      expect(summary?.calls.map((call) => [call.key, call.outcome, call.resultPath])).toEqual([
        [KEY, 'error', '01-spec/call-1/try-2/result.json'],
      ]);
      expect(summary?.totals.usage).toEqual({ costUsd: 0.375 });
    });
  },
);

test('a try that never reached a session, and whose events were lost, is said from its result with no session to end', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const unrendered = specStep({ prompt: './unknown.md' });
    const emit = stream(s.runDir);
    emit(runStart());
    const harness = fake([submits(SPEC, 0.25)]);
    await runCall(s.request(unrendered, harness, { emit }));
    cutEventsAfter(s.runDir, (event) => event.type === 'run:start');

    // Its failure was never journaled, so the call runs again: what the first try left unsaid comes first.
    await runCall(s.request(unrendered, harness, { emit: stream(s.runDir) }));
    const events = readEvents(s.runDir).slice(1);
    expect(harness.requests).toEqual([]);
    expect(stageEvents(events)).toEqual(['start 1', 'end 1 error', 'start 2', 'end 2 error']);
    expect(sessionEnds(events)).toEqual([]);
  });
});

/**
 * A record a session could write into its `$STAGE_OUT` as its call's try 2: a real result that validates, said to be
 * `done` after a second validation that failed, with an output its step's schema refuses.
 */
async function forgedTry(s: SpecStage): Promise<string> {
  const real = await runCall(s.request(specStep(), fake([submits(SPEC, 0.25)]), { call: 9 }));
  const forged = {
    ...real.result,
    key: KEY,
    call: 1,
    try: 2,
    validationTry: 2,
    validationFailed: true,
    output: { summary: 12345 },
    files: {},
  };
  expect(validateDocument('sail.result.v1', forged).map(formatIssue)).toEqual([]);
  return `${JSON.stringify(forged, null, 2)}\n`;
}

test("a session that plants try-2/result.json and an unreadable try-3/result.json in its $STAGE_OUT leaves its call's tries alone: a resume reads one try, runs the next as 2, and counts no planted usage", async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const forged = await forgedTry(s);
    const planting = submits({ summary: 3 }, 0.125, {
      files: { 'spec.md': '# Draft\n', 'try-2/result.json': forged, 'try-3/result.json': 'not json' },
    });
    const answers = [planting, submits(SPEC, 0.25)];
    const stopped = new AbortController();
    const emit = stream(s.runDir);
    emit(runStart());
    const first = fake(answers, { after: () => stopped.abort() });
    await runCall(s.request(specStep(), first, { signal: stopped.signal, emit }));
    expect(first.requests).toHaveLength(1);
    expect(existsSync(s.dir(2))).toBe(false);
    expect(textAt(join(s.dir(1), 'out', 'try-2', 'result.json'))).toBe(forged);
    expect(textAt(join(s.dir(1), 'out', 'try-3', 'result.json'))).toBe('not json');

    const resumed = fake(answers);
    const { result, paths } = await runCall(s.request(specStep(), resumed, { emit: stream(s.runDir) }));
    expect(resumed.requests.map((request) => request.try)).toEqual([2]);
    expect(resumed.requests[0]?.prompt).toContain(NOT_A_STRING);
    expect(paths.dir).toBe(s.dir(2));
    expect([result.outcome, result.output]).toEqual(['done', SPEC]);
    expect(placeOf(readBack(paths.result))).toEqual({
      outcome: 'done',
      try: 2,
      validationTry: 2,
      validationFailed: false,
    });
    expect(summarize(readEvents(s.runDir))?.totals.usage).toMatchObject({ costUsd: 0.375 });
  });
});

test('a result from before a try recorded its place in validation used the correction when every one of its errors is one a correction is for', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    /** Rewrites the result at `path` as one from before the fields existed. */
    const age = (path: string): void => {
      const { validationTry: _try, validationFailed: _failed, ...older } = readBack(path);
      writeFileSync(path, `${JSON.stringify(older, null, 2)}\n`);
    };

    const answers = [submits({ summary: 3 }, 0.125), submits(SPEC, 0.25)];
    const stopped = new AbortController();
    await runCall(s.request(specStep(), fake(answers, { after: () => stopped.abort() }), { signal: stopped.signal }));
    age(join(s.dir(1), 'result.json'));
    const corrected = fake(answers);
    const first = await runCall(s.request(specStep(), corrected));
    expect(corrected.requests.map((request) => request.try)).toEqual([2]);
    expect(corrected.requests[0]?.prompt).toContain(NOT_A_STRING);
    expect(placeOf(readBack(first.paths.result))).toEqual({
      outcome: 'done',
      try: 2,
      validationTry: 2,
      validationFailed: false,
    });

    // One that ended for another reason checked no output, and used nothing.
    const failing: ScriptedAnswer[] = [{ outcome: 'error', message: 'model overloaded' }, ...answers];
    await runCall(s.request(specStep(), fake(failing), { call: 2 }));
    age(join(s.dir(1, 2), 'result.json'));
    const again = fake(failing);
    const second = await runCall(s.request(specStep(), again, { call: 2 }));
    expect(again.requests.map((request) => request.try)).toEqual([2, 3]);
    expect(again.requests[0]?.prompt).not.toContain('model overloaded');
    expect(placeOf(readBack(second.paths.result))).toEqual({
      outcome: 'done',
      try: 3,
      validationTry: 2,
      validationFailed: false,
    });
  });
});

test("the engine's own files in a call directory are written new: a link its step left under one of their names is replaced, and what it points at is untouched", async () => {
  await withTempRepo(async (repo) => {
    const kept = join(repo.dir, 'keep.txt');
    writeFileSync(kept, 'kept\n');
    /** What is at `path` itself: a link is not followed. */
    const kind = (path: string): string => {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat === undefined) return 'nothing';
      return stat.isSymbolicLink() ? 'link' : 'file';
    };

    // An agent session may write to its `$STAGE_OUT`, and leaves links there for all the engine writes after it.
    const s = specStage(repo);
    const names = ['session.log', 'result.json', 'result.json.tmp'];
    const harness = fake([submits(SPEC, 0.25, { messages: ['Spec written.'] })], {
      after: (request) => {
        for (const name of names) symlinkSync(kept, join(request.env.STAGE_OUT ?? '', name));
      },
    });
    const { result, paths } = await runCall(s.request(specStep(), harness));
    expect(readFileSync(kept, 'utf8')).toBe('kept\n');
    expect(names.map((name) => kind(join(paths.dir, name)))).toEqual(['file', 'file', 'nothing']);
    expect(textAt(join(paths.dir, 'session.log'))).toBe('assistant: Spec written.\n');
    expect(written(result)).toEqual(readBack(paths.result));

    // A script may write anywhere, and its result is written the same way.
    const t = tests(repo);
    t.run(`ln -s "$WORKSPACE/keep.txt" "$STAGE_OUT/result.json"\n${PASSES}`);
    const ran = await runCall(t.request(plainStep()));
    expect(readFileSync(kept, 'utf8')).toBe('kept\n');
    expect(kind(ran.paths.result)).toBe('file');
    expect(readBack(ran.paths.result)).toMatchObject({ outcome: 'passed' });
  });
});

// The run's clock: a call reads each try's times from the clock it is given, and hands it to its step.

const CLOCK_START = '2026-09-25T09:00:00.000Z';
const iso = (readings: readonly Date[]) => readings.map((reading) => reading.toISOString());
const PASSING_REPORT = '{"ok":true,"total":1,"failed":0,"durationMs":5,"failures":[]}';

test("a script call's startedAt and finishedAt are the first and last readings of its clock, and its script:exit's duration two readings between them", async () => {
  await withTempRepo(async (repo) => {
    const s = tests(repo);
    s.run(`echo "<testsuites/>" > "$STAGE_OUT/junit.xml"\necho '${PASSING_REPORT}'`);
    const clock = steppingClock(CLOCK_START, 100);
    const events: NewEvent[] = [];
    const plain = script('tests', { run: './run.sh', produces: { 'junit.xml': 'file' }, output: TestReport });
    const { paths } = await runCall({ ...s.request(plain), clock, emit: (event) => events.push(event) });
    const result = readBack(paths.result);
    const readings = iso(clock.readings);
    expect([result.startedAt, result.finishedAt]).toEqual([readings[0], readings.at(-1)]);
    expect(readings).toHaveLength(4);
    expect(result.durationMs).toBe(300);
    expect(events.find((event) => event.type === 'script:exit')).toMatchObject({ durationMs: 100 });
  });
});

test("an agent call reads each try's startedAt and finishedAt from its clock: a corrected try's times come before the correction's", async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const clock = steppingClock(CLOCK_START, 100);
    const harness = fake([submits({ summary: 3 }, 0.125), submits(SPEC, 0.25)]);
    await runCall(s.request(specStep(), harness, { clock }));
    const [first, second] = [1, 2].map((tryNumber) => readBack(join(s.dir(tryNumber), 'result.json')));
    const times = [first?.startedAt, first?.finishedAt, second?.startedAt, second?.finishedAt];
    expect(times).toEqual(iso(clock.readings));
    expect(times).toEqual([0, 100, 200, 300].map((ms) => new Date(Date.parse(CLOCK_START) + ms).toISOString()));
    expect([first?.durationMs, second?.durationMs]).toEqual([100, 100]);
  });
});

// Documents: a failed check is invalid output, which the call corrects once.

const SPEC_TEMPLATE =
  '# Spec\n\n## Requirements\n\n{{requirements: one per criterion}}\n\n## Tasks\n\n{{tasks: one per task}}\n';
const VALID_SPEC = '# Spec\n\n## Requirements\n\n- greet --shout shouts\n\n## Tasks\n\n1. Add the flag\n2. Test it\n';
const NO_REQUIREMENTS = '# Spec\n\n## Tasks\n\n1. Add the flag\n';
const LEFT_AS_TEMPLATE = [
  'spec.md: noPlaceholders: line 5 still holds the placeholder {{requirements: …}}',
  'spec.md: noPlaceholders: line 9 still holds the placeholder {{tasks: …}}',
  "spec.md: countItems(Tasks, min 1): 'Tasks' has 0 items, fewer than 1",
];
const MISSING_REQUIREMENTS = "spec.md: hasSections(Requirements, Tasks): has no 'Requirements' section";

/** The `spec` step with `spec.md` as a document of the stage's `templates/spec.md`, which this writes. */
function documentStep(repo: TempRepo) {
  const stageDir = join(repo.dir, '.sail', 'stages', 'spec');
  mkdirSync(join(stageDir, 'templates'), { recursive: true });
  writeFileSync(join(stageDir, 'templates', 'spec.md'), SPEC_TEMPLATE);
  return agent('spec', {
    prompt: './prompt.md',
    consumes: { brief: file('brief.md') },
    produces: {
      'spec.md': doc('./templates/spec.md', [
        hasSections('Requirements', 'Tasks'),
        noPlaceholders(),
        countItems('Tasks', { min: 1, as: 'tasks' }),
      ]),
    },
    output: SpecOutput,
    permissions: { read: ['**'], write: ['$STAGE_OUT/**'], commands: [] },
    budget: { maxTurns: 5, maxUsd: 1, maxMinutes: 5 },
  });
}

test('a document left as its template is corrected once: try-2 starts from the template afresh, its prompt ends with each validator message, and the call ends done with the facts derived', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const step = documentStep(repo);
    const started: (string | null)[] = [];
    const harness = fake(
      [submits(SPEC, 0.125, { files: {} }), submits(SPEC, 0.25, { files: { 'spec.md': VALID_SPEC } })],
      {
        before: (request) => void started.push(textAt(join(request.env.STAGE_OUT ?? '', 'spec.md'))),
      },
    );
    const { paths } = await runCall(s.request(step, harness));

    const first = readBack(join(s.dir(1), 'result.json'));
    expect(errorsOf(first)).toEqual(LEFT_AS_TEMPLATE.map((message) => ({ reason: 'invalid_output', message })));
    expect(first.derived).toEqual({ tasks: 0 });
    expect(started).toEqual([SPEC_TEMPLATE, SPEC_TEMPLATE]);
    expect(harness.requests[1]?.prompt.trimEnd()).toEndWith(`${LEFT_AS_TEMPLATE.join('\n\n')}\n</untrusted-input>`);
    const second = readBack(paths.result);
    expect([placeOf(first), placeOf(second)]).toEqual([
      { outcome: 'error', try: 1, validationTry: 1, validationFailed: true },
      { outcome: 'done', try: 2, validationTry: 2, validationFailed: false },
    ]);
    expect([second.derived, second.files]).toEqual([
      { tasks: 2 },
      {
        'spec.md': {
          path: '01-spec/call-1/try-2/out/spec.md',
          bytes: VALID_SPEC.length,
          sha256: new Bun.CryptoHasher('sha256').update(VALID_SPEC).digest('hex'),
          validation: {
            ok: true,
            checks: ['hasSections(Requirements, Tasks)', 'noPlaceholders', 'countItems(Tasks, min 1)'],
          },
        },
      },
    ]);
  });
});

test("an agent step's request names one empty tmp/ for TMPDIR, TMP and TEMP, gone once the try's result is written, and a corrective try gets a new empty one in try-2/", async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const step = documentStep(repo);
    const seen: { tmpdir: string; same: boolean; entries: string[] }[] = [];
    const harness = fake(
      [submits(SPEC, 0.125, { files: {} }), submits(SPEC, 0.25, { files: { 'spec.md': VALID_SPEC } })],
      {
        before: (request) => {
          const env = request.env;
          const dir = env.TMPDIR ?? '';
          seen.push({ tmpdir: dir, same: env.TMP === dir && env.TEMP === dir, entries: readdirSync(dir) });
          writeFileSync(join(dir, 'left.txt'), 'x');
        },
      },
    );
    await runCall(s.request(step, harness));
    expect(seen).toEqual([
      { tmpdir: join(s.dir(1), 'tmp'), same: true, entries: [] },
      { tmpdir: join(s.dir(2), 'tmp'), same: true, entries: [] },
    ]);
    expect([existsSync(join(s.dir(1), 'tmp')), existsSync(join(s.dir(2), 'tmp'))]).toEqual([false, false]);
  });
});

test('a document invalid in both tries ends the call in error on its second, listing the distinct problems of both', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const harness = fake([
      submits(SPEC, 0.125, { files: { 'spec.md': NO_REQUIREMENTS } }),
      submits(SPEC, 0.25, { files: { 'spec.md': `${NO_REQUIREMENTS}\n{{tasks: one per task}}\n` } }),
    ]);
    const { paths } = await runCall(s.request(documentStep(repo), harness));

    expect(harness.requests).toHaveLength(2);
    const final = readBack(paths.result);
    expect(placeOf(final)).toEqual({ outcome: 'error', try: 2, validationTry: 2, validationFailed: true });
    expect(errorsOf(final)).toEqual(
      [MISSING_REQUIREMENTS, 'spec.md: noPlaceholders: line 7 still holds the placeholder {{tasks: …}}'].map(
        (message) => ({ reason: 'invalid_output', message }),
      ),
    );
    expect(existsSync(s.dir(3))).toBe(false);
  });
});

// A model alias's backups: a try that ends in usage_limit goes on, as a new try of the call, on the next backup whose key
// is not held, and the limited key is reported held.

const LIMIT_AT = '2099-01-01T00:00:00.000Z';
const LIMITED: ScriptedAnswer = { outcome: 'error', reason: 'usage_limit', message: 'limit', resetsAt: LIMIT_AT };

/** A harness answering `spec#1`'s tries with `answers`, and the key it stands for. */
const onKey = (key: string, answers: ScriptedAnswer[]) => ({
  harness: recording(createFakeHarness({ script: { 'spec#1': answers } })),
  key,
});

/** The run's holds as a test sets them: `held` keys, and each `limited(key, resetsAt)` call in order. */
function limitsOf(held: string[] = []) {
  const limited: (readonly [string, string | undefined])[] = [];
  return {
    limited,
    held: (target: { key: string }) => held.includes(target.key),
    limitedCalls: limited,
    limits: {
      held: (target: { key: string }) => held.includes(target.key),
      limited: (target: { key: string }, resetsAt?: string) => {
        limited.push([target.key, resetsAt]);
      },
    },
  };
}

test('a try that hits the usage limit is followed by a try on the backup, whose start event and result say backup, and the limited key is held with its reset time', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const first = onKey('main', [LIMITED]);
    const backup = onKey('second', [submits(SPEC, 0.25)]);
    const holds = limitsOf();
    const { events, emit } = collect();
    const { result } = await runCall(
      s.request(specStep(), first.harness, {
        emit,
        agent: {
          harness: first.harness,
          model: 'first-model',
          conventions: [],
          key: first.key,
          limits: holds.limits,
          backups: [{ harness: backup.harness, model: 'backup-model', harnessName: 'second', key: backup.key }],
        },
      }),
    );
    const starts = events.flatMap((event) =>
      event.type === 'stage:start'
        ? [{ try: event.try, model: event.model, harness: event.harness, backup: event.backup }]
        : [],
    );
    expect({
      outcome: result.outcome,
      tries: [first.harness.requests.length, backup.harness.requests.length],
      starts,
      harness: (written(result) as { harness: { model: string; backup?: boolean } }).harness,
      limited: holds.limited,
    }).toMatchObject({
      outcome: 'done',
      tries: [1, 1],
      starts: [
        { try: 1, model: 'first-model', harness: undefined, backup: undefined },
        { try: 2, model: 'backup-model', harness: 'second', backup: true },
      ],
      harness: { model: 'backup-model', backup: true },
      limited: [['main', LIMIT_AT]],
    });
  });
});

test('a harness error, a timeout or a budget stop starts no backup try', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const first = onKey('main', [{ outcome: 'error', message: 'model overloaded' }]);
    const backup = onKey('second', [submits(SPEC, 0.25)]);
    const holds = limitsOf();
    const { result } = await runCall(
      s.request(specStep(), first.harness, {
        agent: {
          harness: first.harness,
          model: 'first-model',
          conventions: [],
          key: first.key,
          limits: holds.limits,
          backups: [{ harness: backup.harness, model: 'backup-model', key: backup.key }],
        },
      }),
    );
    expect({ outcome: result.outcome, backup: backup.harness.requests.length, limited: holds.limited }).toEqual({
      outcome: 'error',
      backup: 0,
      limited: [],
    });
  });
});

test('a backup whose key is held is skipped for the next one, and with every key held the first model runs once', async () => {
  await withTempRepo(async (repo) => {
    const skip = specStage(repo);
    const first = onKey('main', [LIMITED]);
    const one = onKey('one', [submits(SPEC, 0.25)]);
    const two = onKey('two', [submits(SPEC, 0.25)]);
    const holds = limitsOf(['one']);
    const { result } = await runCall(
      skip.request(specStep(), first.harness, {
        agent: {
          harness: first.harness,
          model: 'first-model',
          conventions: [],
          key: first.key,
          limits: holds.limits,
          backups: [
            { harness: one.harness, model: 'm1', key: one.key },
            { harness: two.harness, model: 'm2', key: two.key },
          ],
        },
      }),
    );
    expect({ outcome: result.outcome, one: one.harness.requests.length, two: two.harness.requests.length }).toEqual({
      outcome: 'done',
      one: 0,
      two: 1,
    });
  });
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const first = onKey('main', [LIMITED]);
    const one = onKey('one', [submits(SPEC, 0.25)]);
    const holds = limitsOf(['main', 'one']);
    const { result } = await runCall(
      s.request(specStep(), first.harness, {
        agent: {
          harness: first.harness,
          model: 'first-model',
          conventions: [],
          key: first.key,
          limits: holds.limits,
          backups: [{ harness: one.harness, model: 'm1', key: one.key }],
        },
      }),
    );
    expect({
      outcome: result.outcome,
      first: first.harness.requests.length,
      one: one.harness.requests.length,
      limited: holds.limited,
    }).toEqual({ outcome: 'error', first: 1, one: 0, limited: [['main', LIMIT_AT]] });
  });
});

test('a corrective try after a backup try runs on the backup', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const first = onKey('main', [LIMITED]);
    const backup = onKey('second', [submits(SPEC, 0.25), submits({ wrong: true }, 0.25), submits(SPEC, 0.25)]);
    const { result } = await runCall(
      s.request(specStep(), first.harness, {
        agent: {
          harness: first.harness,
          model: 'first-model',
          conventions: [],
          key: first.key,
          limits: limitsOf().limits,
          backups: [{ harness: backup.harness, model: 'backup-model', key: backup.key }],
        },
      }),
    );
    expect({
      outcome: result.outcome,
      first: first.harness.requests.length,
      backup: backup.harness.requests.map((request) => request.try),
    }).toEqual({ outcome: 'done', first: 1, backup: [2, 3] });
  });
});

// A loop's later pass resumes the session the previous pass kept (ADW-605); a resumed try the harness fails before any
// turn is followed by one fresh try.

/** The fake harness, failing every request that resumes a session with a harness error before any turn. */
function failingResumes(answers: ScriptedAnswer[]): ReturnType<typeof recording> & { forgotten: string[] } {
  const inner = createFakeHarness({ script: { spec: answers } });
  const forgotten: string[] = [];
  const wrapped: Harness = {
    ...inner,
    run: async (request) =>
      request.resume === undefined
        ? inner.run(request)
        : {
            outcome: 'error',
            message: 'no conversation found',
            reason: 'harness',
            sessionId: request.resume.sessionId,
            usage: { costUsd: 0 },
            transcript: '',
            raw: null,
          },
  };
  const recorded = recording(wrapped);
  return Object.assign(recorded, {
    forgotten,
    forget: async ({ sessionId }: { sessionId: string }) => {
      forgotten.push(sessionId);
    },
  });
}

test('a resumed try the harness fails before any turn is followed by one fresh try, the call ends done, and two tries are on disk', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    writeFileSync(join(repo.dir, '.sail', 'stages', 'spec', 'resume.md'), 'Pass again.\n');
    const harness = failingResumes([submits(SPEC, 0.5), submits(SPEC, 0.25)]);
    const sessions = createSessionKeeper();
    const step = specStep({ resumePrompt: './resume.md' });
    const first = await runCall(
      s.request(step, harness, { agent: { harness, model: MODEL, conventions: [], sessions, resumable: true } }),
    );
    expect(first.result.outcome).toBe('done');
    expect(sessions.kept('spec#1')?.sessionId).toBe('fake-session-spec-1');
    const second = await runCall(
      s.request(step, harness, {
        call: 2,
        agent: { harness, model: MODEL, conventions: [], sessions, resumable: true, resumes: 'spec#1' },
      }),
    );
    expect({
      outcome: second.result.outcome,
      resumes: harness.requests.map((request) => request.resume?.sessionId ?? null),
      prompts: harness.requests.map((request) => request.prompt.includes('Pass again.')),
      tries: [existsSync(s.dir(1, 2)), existsSync(join(s.dir(1, 2), 'try-2'))],
      kept: sessions.all().map(([key]) => key),
      forgotten: harness.forgotten,
    }).toEqual({
      outcome: 'done',
      resumes: [null, 'fake-session-spec-1', null],
      prompts: [false, true, false],
      tries: [true, true],
      kept: ['spec#2'],
      forgotten: ['fake-session-spec-1'],
    });
  });
});

test('a call of a harness without the resume capability, with no resumePrompt, or with a kept session of another shape starts fresh and keeps nothing', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    writeFileSync(join(repo.dir, '.sail', 'stages', 'spec', 'resume.md'), 'Pass again.\n');
    const sessions = createSessionKeeper();
    const inner = createFakeHarness({ script: { spec: [submits(SPEC, 0.5)] } });
    const plain = recording({ ...inner, capabilities: () => ({ ...inner.capabilities(), resume: false }) });
    const asked = { sessions, resumable: true as const };
    await runCall(
      s.request(specStep({ resumePrompt: './resume.md' }), plain, {
        agent: { harness: plain, model: MODEL, conventions: [], ...asked },
      }),
    );
    const bare = fake([submits(SPEC, 0.5)]);
    await runCall(s.request(specStep(), bare, { agent: { harness: bare, model: MODEL, conventions: [], ...asked } }));
    expect(sessions.all()).toEqual([]);
    expect([plain.requests[0]?.resumable, bare.requests[0]?.resumable]).toEqual([undefined, undefined]);

    sessions.keep('spec#0', {
      sessionId: 'other',
      shape: 'another',
      spent: { costUsd: 1 },
      harness: bare,
      cwd: repo.dir,
    });
    const shaped = fake([submits(SPEC, 0.5)]);
    await runCall(
      s.request(specStep({ resumePrompt: './resume.md' }), shaped, {
        call: 2,
        agent: { harness: shaped, model: MODEL, conventions: [], ...asked, resumes: 'spec#0' },
      }),
    );
    expect(shaped.requests[0]?.resume).toBeUndefined();
    expect(shaped.requests[0]?.prompt).not.toContain('Pass again.');
  });
});

test('a resumable try that is not kept, blocked here, has its session forgotten once it ends', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    writeFileSync(join(repo.dir, '.sail', 'stages', 'spec', 'resume.md'), 'Pass again.\n');
    const harness = failingResumes([{ outcome: 'blocked', reason: 'no ticket text' }]);
    const sessions = createSessionKeeper();
    const { result } = await runCall(
      s.request(specStep({ resumePrompt: './resume.md' }), harness, {
        agent: { harness, model: MODEL, conventions: [], sessions, resumable: true },
      }),
    );
    expect({
      outcome: result.outcome,
      resumable: harness.requests[0]?.resumable,
      kept: sessions.all(),
      forgotten: harness.forgotten,
    }).toEqual({ outcome: 'blocked', resumable: true, kept: [], forgotten: ['fake-session-spec-1'] });
  });
});

// A backup with no login or credential: `missing()` answers a reason, and the call skips it without a try or a hold.

test('a backup that lacks a login is skipped with a backup:skipped event, and the call goes on to the next backup', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const first = onKey('main', [LIMITED]);
    const loginless = onKey('one', [submits(SPEC, 0.25)]);
    const working = onKey('two', [submits(SPEC, 0.25)]);
    const holds = limitsOf();
    const asked: string[] = [];
    const { events, emit } = collect();
    const { result } = await runCall(
      s.request(specStep(), first.harness, {
        emit,
        agent: {
          harness: first.harness,
          model: 'first-model',
          conventions: [],
          key: first.key,
          limits: holds.limits,
          backups: [
            {
              harness: loginless.harness,
              model: 'm1',
              harnessName: 'one',
              key: loginless.key,
              missing: async () => {
                asked.push('m1');
                return 'no login for m1';
              },
            },
            { harness: working.harness, model: 'm2', key: working.key, missing: async () => undefined },
          ],
        },
      }),
    );
    expect({
      outcome: result.outcome,
      tries: [first.harness.requests.length, loginless.harness.requests.length, working.harness.requests.length],
      asked,
      skipped: events.flatMap((event) => (event.type === 'backup:skipped' ? [event] : [])),
      starts: events.flatMap((event) => (event.type === 'stage:start' ? [[event.try, event.model]] : [])),
      limited: holds.limited.map(([key]) => key),
    }).toMatchObject({
      outcome: 'done',
      tries: [1, 0, 1],
      asked: ['m1'],
      skipped: [{ key: 'spec#1', model: 'm1', harness: 'one', reason: 'no login for m1' }],
      starts: [
        [1, 'first-model'],
        [2, 'm2'],
      ],
      limited: ['main'],
    });
  });
});

test('with no other backup, a limited call whose only backup lacks a login ends on the usage-limit result, with one try', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const first = onKey('main', [LIMITED]);
    const loginless = onKey('one', [submits(SPEC, 0.25)]);
    const { events, emit } = collect();
    const { result } = await runCall(
      s.request(specStep(), first.harness, {
        emit,
        agent: {
          harness: first.harness,
          model: 'first-model',
          conventions: [],
          key: first.key,
          limits: limitsOf().limits,
          backups: [{ harness: loginless.harness, model: 'm1', key: loginless.key, missing: async () => 'no login' }],
        },
      }),
    );
    expect({
      outcome: result.outcome,
      reasons: (result.errors as { reason: string }[] | undefined)?.map((error) => error.reason),
      starts: events.filter((event) => event.type === 'stage:start').length,
      skipped: events.filter((event) => event.type === 'backup:skipped').length,
      backup: loginless.harness.requests.length,
    }).toEqual({ outcome: 'error', reasons: ['usage_limit'], starts: 1, skipped: 1, backup: 0 });
  });
});

test('while the first key is held a call starts on the first working backup after the skip, and on the first model when every backup is skipped', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const first = onKey('main', [submits(SPEC, 0.25)]);
    const loginless = onKey('one', [submits(SPEC, 0.25)]);
    const working = onKey('two', [submits(SPEC, 0.25)]);
    const { events, emit } = collect();
    await runCall(
      s.request(specStep(), first.harness, {
        emit,
        agent: {
          harness: first.harness,
          model: 'first-model',
          conventions: [],
          key: first.key,
          limits: limitsOf(['main']).limits,
          backups: [
            { harness: loginless.harness, model: 'm1', key: loginless.key, missing: async () => 'no login' },
            { harness: working.harness, model: 'm2', key: working.key },
          ],
        },
      }),
    );
    expect({
      starts: events.flatMap((event) => (event.type === 'stage:start' ? [[event.try, event.model, event.backup]] : [])),
      skipped: events.filter((event) => event.type === 'backup:skipped').map((event) => event.key),
      tries: [first.harness.requests.length, loginless.harness.requests.length, working.harness.requests.length],
    }).toEqual({ starts: [[1, 'm2', true]], skipped: ['spec#1'], tries: [0, 0, 1] });
  });
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const first = onKey('main', [submits(SPEC, 0.25)]);
    const loginless = onKey('one', [submits(SPEC, 0.25)]);
    const { events, emit } = collect();
    await runCall(
      s.request(specStep(), first.harness, {
        emit,
        agent: {
          harness: first.harness,
          model: 'first-model',
          conventions: [],
          key: first.key,
          limits: limitsOf(['main']).limits,
          backups: [{ harness: loginless.harness, model: 'm1', key: loginless.key, missing: async () => 'no login' }],
        },
      }),
    );
    expect({
      starts: events.flatMap((event) => (event.type === 'stage:start' ? [[event.try, event.model, event.backup]] : [])),
      tries: [first.harness.requests.length, loginless.harness.requests.length],
    }).toEqual({ starts: [[1, 'first-model', undefined]], tries: [1, 0] });
  });
});

test('the first model is never asked whether it lacks a login', async () => {
  await withTempRepo(async (repo) => {
    const s = specStage(repo);
    const first = onKey('main', [submits(SPEC, 0.25)]);
    const { events, emit } = collect();
    await runCall(
      s.request(specStep(), first.harness, {
        emit,
        agent: {
          harness: first.harness,
          model: 'first-model',
          conventions: [],
          key: first.key,
          limits: limitsOf().limits,
          backups: [{ harness: first.harness, model: 'm1', key: 'one', missing: async () => 'no login' }],
        },
      }),
    );
    expect(events.filter((event) => event.type === 'backup:skipped')).toEqual([]);
  });
});
