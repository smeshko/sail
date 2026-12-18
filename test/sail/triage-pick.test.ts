// The triage workflow's pick stage, run as a script on the bindings the engine lays out, with a stub `sail` that
// answers each port call from files and a temp runs folder reached through $SAIL_CONFIG.
import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withTempRepo } from '../helpers/temp-repo';

const ULID_A = '01M0000000000000000000000A';
const ULID_B = '01M0000000000000000000000B';
const ULID_C = '01M0000000000000000000000C';

const STUB = `#!/usr/bin/env bun
import { readFileSync, existsSync } from 'node:fs';
const [, , , port, op, ...rest] = process.argv;
const dir = process.env.STUB_DIR;
const answer = (name) => {
  const file = dir + '/' + name;
  if (!existsSync(file)) { console.error('no ' + name); process.exit(1); }
  process.stdout.write(readFileSync(file, 'utf8') + '\\n');
};
if (port === 'render') {
  const passages = JSON.parse(await Bun.stdin.text());
  console.log(JSON.stringify(passages.map((p) => '<untrusted-input source="' + p.source + '">\\n' + p.text + '\\n</untrusted-input>')));
} else if (process.env.STUB_FAIL === op) {
  console.error('provider down');
  process.exit(1);
} else if (port === 'ticket-source' && op === 'list') answer('tickets.json');
else if (port === 'ticket-source' && op === 'get') answer('ticket-' + rest[0] + '.json');
else if (port === 'codehost' && op === 'list-designated') answer('prs.json');
else if (port === 'codehost' && op === 'get-pull-request') answer('pr-' + rest[0] + '.json');
else { console.error('unexpected ' + process.argv.slice(2).join(' ')); process.exit(1); }
`;

interface TicketSeed {
  key: string;
  state?: string;
  comments?: string[];
  description?: string;
  /** Its `get` fails, as a provider error on one ticket does. */
  unreadable?: boolean;
}
interface RunSeed {
  id: string;
  source: object;
  status?: string;
  stopReason?: string;
  message?: string;
  calls?: object[];
  /** Files written inside the run directory, by run-relative path: result.json and logs. */
  files?: Record<string, string | object>;
}

/** Runs pick on the seeds: its exit code, printed output, trail and the stderr. */
async function pick(
  seed: {
    tickets?: TicketSeed[];
    prs?: { number: number; comments?: string[]; unreadable?: boolean }[];
    runs?: RunSeed[];
    fail?: string;
  },
  config: 'run' | 'checkout' = 'run',
) {
  return await withTempRepo((repo) => {
    const stub = join(repo.home, 'stub');
    const bin = join(repo.home, 'bin');
    const out = join(repo.home, 'out');
    const runs = join(repo.home, 'sandbox', '.sail-runs');
    for (const dir of [stub, bin, out, runs]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(bin, 'sail'), STUB);
    chmodSync(join(bin, 'sail'), 0o755);
    const state = (type: string) => ({ type, name: type });
    const tickets = seed.tickets ?? [];
    const listed = tickets.map((t) => ({
      ticketKey: t.key,
      title: `Title ${t.key}`,
      url: `fake://${t.key}`,
      description: t.description ?? `Describes ${t.key}`,
      state: state(t.state ?? 'started'),
      labels: ['needs-human'],
      raw: {},
    }));
    writeFileSync(join(stub, 'tickets.json'), JSON.stringify(listed));
    for (const [i, t] of tickets.entries()) {
      if (t.unreadable) continue;
      const comments = (t.comments ?? []).map((body) => ({ author: 'someone', body }));
      writeFileSync(join(stub, `ticket-${t.key}.json`), JSON.stringify({ ...listed[i], comments }));
    }
    const prs = seed.prs ?? [];
    const listedPrs = prs.map((p) => ({
      number: p.number,
      url: `fake://pr/${p.number}`,
      title: `PR ${p.number}`,
      base: 'staging',
      head: `h${p.number}`,
      headSha: 'a'.repeat(40),
      draft: false,
      state: 'open',
      labels: ['needs-human'],
      raw: {},
    }));
    writeFileSync(join(stub, 'prs.json'), JSON.stringify(listedPrs));
    for (const [i, p] of prs.entries()) {
      if (p.unreadable) continue;
      const comments = (p.comments ?? []).map((body) => ({ author: 'someone', body }));
      writeFileSync(
        join(stub, `pr-${p.number}.json`),
        JSON.stringify({
          ...listedPrs[i],
          body: `Body of ${p.number}`,
          author: 'a',
          baseSha: 'b',
          fork: false,
          comments,
        }),
      );
    }
    for (const r of seed.runs ?? []) {
      mkdirSync(join(runs, r.id), { recursive: true });
      writeFileSync(
        join(runs, r.id, 'summary.json'),
        JSON.stringify({
          schema: 'sail.summary.v1',
          runId: r.id,
          workflow: 'factory@12',
          source: r.source,
          status: r.status ?? 'failed',
          stopReason: r.stopReason ?? 'stage_error',
          ...(r.message === undefined ? {} : { message: r.message }),
          calls: r.calls ?? [],
        }),
      );
      for (const [path, content] of Object.entries(r.files ?? {})) {
        mkdirSync(join(runs, r.id, path, '..'), { recursive: true });
        writeFileSync(join(runs, r.id, path), typeof content === 'string' ? content : JSON.stringify(content));
      }
    }
    const sailConfig =
      config === 'run'
        ? join(runs, 'FAKE-0-RUN', 'definition', '.sail', 'project.yaml')
        : join(repo.home, 'sandbox', '.sail', 'project.yaml');
    const child = Bun.spawnSync(
      [join(import.meta.dir, '../../packages/sail-workflows/workflows/triage/stages/01-pick/run.sh')],
      {
        cwd: repo.dir,
        env: {
          ...repo.env,
          PATH: `${bin}:${repo.env.PATH}`,
          SAIL_BUN: process.execPath,
          STAGE_OUT: out,
          SAIL_CONFIG: sailConfig,
          STUB_DIR: stub,
          ...(seed.fail === undefined ? {} : { STUB_FAIL: seed.fail }),
        },
      },
    );
    const stdout = child.stdout.toString().trim();
    return {
      code: child.exitCode,
      stderr: child.stderr.toString(),
      printed: stdout === '' ? null : JSON.parse(stdout.split('\n').at(-1) as string),
      trail: existsSync(join(out, 'trail.md')) ? readFileSync(join(out, 'trail.md'), 'utf8') : '',
    };
  });
}

const ticketRun = (key: string, ulid: string, extra: Partial<RunSeed> = {}): RunSeed => ({
  id: `${key}-${ulid}`,
  source: { kind: 'ticket', ticketKey: key },
  ...extra,
});
const marker = (run: string) => `<!-- sail:triage run=${run} cause=code requeued=true -->`;

test('with two untriaged tickets and a pull request, the item whose last run is oldest is picked, three waiting', async () => {
  const result = await pick({
    tickets: [{ key: 'FAKE-1' }, { key: 'FAKE-2' }],
    prs: [{ number: 5 }],
    runs: [
      ticketRun('FAKE-1', ULID_B),
      ticketRun('FAKE-2', ULID_A, { stopReason: 'workflow_failed' }),
      { id: `pr-5-${ULID_C}`, source: { kind: 'pr', number: 5, headSha: 'a'.repeat(40), via: 'watch' } },
    ],
  });
  expect(result.code).toBe(0);
  expect(result.printed.waiting).toBe(3);
  expect(result.printed.item).toEqual({
    kind: 'ticket',
    ref: 'FAKE-2',
    title: 'Title FAKE-2',
    url: 'fake://FAKE-2',
    stateType: 'started',
    lastRun: { runId: `FAKE-2-${ULID_A}`, workflow: 'factory', status: 'failed', stopReason: 'workflow_failed' },
    label: 'factory',
    requeueAllowed: false,
    requeuedBefore: false,
  });
});

test('a ticket whose marker names its last run is skipped, and one whose marker names an earlier run is picked', async () => {
  const result = await pick({
    tickets: [
      { key: 'FAKE-1', comments: [marker(`FAKE-1-${ULID_B}`)] },
      { key: 'FAKE-2', comments: [marker(`FAKE-2-${ULID_A}`)] },
    ],
    runs: [ticketRun('FAKE-1', ULID_B), ticketRun('FAKE-2', ULID_A), ticketRun('FAKE-2', ULID_C)],
  });
  expect(result.printed.waiting).toBe(1);
  expect(result.printed.item.ref).toBe('FAKE-2');
  expect(result.printed.item.lastRun.runId).toBe(`FAKE-2-${ULID_C}`);
  expect(result.printed.item.requeuedBefore).toBe(true);
});

test("a comment naming another item's newer run puts it in the trail but never makes it the last run", async () => {
  const result = await pick({
    tickets: [{ key: 'FAKE-1', comments: [`see FAKE-2-${ULID_C}`] }],
    runs: [
      ticketRun('FAKE-1', ULID_A, { stopReason: 'workflow_failed' }),
      ticketRun('FAKE-2', ULID_C, { stopReason: 'stage_error' }),
    ],
  });
  expect(result.printed.item.lastRun.runId).toBe(`FAKE-1-${ULID_A}`);
  expect(result.printed.item.requeueAllowed).toBe(false);
  expect(result.trail).toContain(`### FAKE-2-${ULID_C}`);
});

test('a completed or canceled ticket is never picked', async () => {
  const result = await pick({
    tickets: [
      { key: 'FAKE-1', state: 'completed' },
      { key: 'FAKE-2', state: 'canceled' },
    ],
    runs: [ticketRun('FAKE-1', ULID_A), ticketRun('FAKE-2', ULID_B)],
  });
  expect(result.printed).toEqual({ item: null, waiting: 0 });
});

test('trail.md wraps each comment as untrusted input and holds the last run status, stop reason and failing call error', async () => {
  const result = await pick({
    tickets: [{ key: 'FAKE-7', comments: ['please look at the flaky bit'] }],
    runs: [
      ticketRun('FAKE-7', ULID_A, {
        status: 'failed',
        stopReason: 'stage_error',
        calls: [
          { key: 'intake#1', outcome: 'passed', durationMs: 1, resultPath: '00-intake/call-1/result.json' },
          { key: 'implement#1', outcome: 'error', durationMs: 1, resultPath: '02-implement/call-1/result.json' },
        ],
        files: {
          '02-implement/call-1/result.json': {
            outcome: 'error',
            errors: [{ reason: 'harness', message: 'the provider answered 529 overloaded' }],
          },
        },
      }),
    ],
  });
  expect(result.trail).toMatch(/<untrusted-input source="[^"]*">\nplease look at the flaky bit\n<\/untrusted-input>/);
  expect(result.trail).toContain(`FAKE-7-${ULID_A}`);
  expect(result.trail).toContain('status: failed');
  expect(result.trail).toContain('stop reason: stage_error');
  expect(result.trail).toContain('implement#1: error');
  expect(result.trail).toContain('the provider answered 529 overloaded');
  expect(result.trail).not.toContain('intake#1');
});

test('a failed script call gets its output and the tail of its stderr.log, and the run its message', async () => {
  const result = await pick({
    tickets: [{ key: 'FAKE-8' }],
    runs: [
      ticketRun('FAKE-8', ULID_A, {
        stopReason: 'workflow_failed',
        message: 'validate failed twice',
        calls: [{ key: 'validate#2', outcome: 'failed', durationMs: 1, resultPath: '06-validate/call-2/result.json' }],
        files: {
          '06-validate/call-2/result.json': { kind: 'script', outcome: 'failed', output: { failed: ['counter'] } },
          '06-validate/call-2/stderr.log': 'running counter.test.ts\nexpected 3 but received 4\n',
        },
      }),
    ],
  });
  expect(result.trail).toContain('validate failed twice');
  expect(result.trail).toContain('validate#2: failed');
  expect(result.trail).toContain('expected 3 but received 4');
  expect(result.trail).toContain('{"failed":["counter"]}');
});

test("every text a run holds (its message, an error, a blocked reason, a failed output, a log and a judge's output) is wrapped as untrusted input", async () => {
  const id = `FAKE-8-${ULID_A}`;
  const result = await pick({
    tickets: [{ key: 'FAKE-8' }],
    runs: [
      ticketRun('FAKE-8', ULID_A, {
        message: 'run message ~~~~',
        calls: [
          { key: 'implement#1', outcome: 'error', durationMs: 1, resultPath: '02-implement/call-1/result.json' },
          { key: 'spec#1', outcome: 'blocked', durationMs: 1, resultPath: '01-spec/call-1/result.json' },
          { key: 'validate#2', outcome: 'failed', durationMs: 1, resultPath: '06-validate/call-2/result.json' },
          { key: 'judge#1', outcome: 'done', durationMs: 1, resultPath: '07-judge/call-1/result.json' },
        ],
        files: {
          '02-implement/call-1/result.json': { outcome: 'error', errors: [{ reason: 'harness', message: 'err text' }] },
          '01-spec/call-1/result.json': { outcome: 'blocked', reason: 'blocked text' },
          '06-validate/call-2/result.json': { kind: 'script', outcome: 'failed', output: { says: 'output text' } },
          '06-validate/call-2/stderr.log': 'log text\n',
          '07-judge/call-1/result.json': { outcome: 'done', output: { verdict: 'judge text' } },
        },
      }),
    ],
  });
  const wrapped = (source: string, text: string) =>
    new RegExp(`<untrusted-input source="run ${id}, ${source}">\\n[^<]*${text}[^<]*\\n</untrusted-input>`);
  expect(result.trail).toMatch(wrapped('message', 'run message ~~~~'));
  expect(result.trail).toMatch(wrapped('implement#1, error', 'err text'));
  expect(result.trail).toMatch(wrapped('spec#1, blocked reason', 'blocked text'));
  expect(result.trail).toMatch(wrapped('validate#2, output', 'output text'));
  expect(result.trail).toMatch(wrapped('validate#2, stderr', 'log text'));
  expect(result.trail).toMatch(wrapped('judge#1, output', 'judge text'));
  expect(result.trail).not.toContain('\n~~~~\n');
});

test('a pull request is found by source.number though no comment names a run', async () => {
  const result = await pick({
    prs: [{ number: 5 }],
    runs: [{ id: `pr-5-${ULID_A}`, source: { kind: 'pr', number: 5, headSha: 'a'.repeat(40), via: 'watch' } }],
  });
  expect(result.printed.item.kind).toBe('pr');
  expect(result.printed.item.ref).toBe('5');
  expect(result.printed.item.lastRun.runId).toBe(`pr-5-${ULID_A}`);
});

test('an item with no run is picked after those with one, with a null last run and no requeue', async () => {
  const result = await pick({ tickets: [{ key: 'FAKE-1' }], prs: [{ number: 5 }], runs: [] }, 'checkout');
  expect(result.printed.item.ref).toBe('FAKE-1');
  expect(result.printed.item.lastRun).toBeNull();
  expect(result.printed.item.requeueAllowed).toBe(false);
});

test('with no needs-human item, item is null, the exit code 0 and trail.md exists', async () => {
  const result = await pick({});
  expect(result.code).toBe(0);
  expect(result.printed).toEqual({ item: null, waiting: 0 });
  expect(result.trail.trim()).not.toBe('');
});

test('a list that fails exits 1', async () => {
  const result = await pick({ tickets: [{ key: 'FAKE-1' }], fail: 'list' });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('provider down');
});

test('a ticket or pull request that cannot be read is skipped, said on stderr, and the others are still picked', async () => {
  const result = await pick({
    tickets: [{ key: 'FAKE-1', unreadable: true }, { key: 'FAKE-2' }],
    prs: [{ number: 5, unreadable: true }, { number: 6 }],
    runs: [
      ticketRun('FAKE-1', ULID_A),
      ticketRun('FAKE-2', ULID_C),
      { id: `pr-5-${ULID_A}`, source: { kind: 'pr', number: 5 } },
      { id: `pr-6-${ULID_B}`, source: { kind: 'pr', number: 6 } },
    ],
  });
  expect(result.code).toBe(0);
  expect(result.stderr).toContain('skipping ticket FAKE-1');
  expect(result.stderr).toContain('skipping pull request 5');
  expect(result.printed.waiting).toBe(2);
  expect(result.printed.item.ref).toBe('6');
});
