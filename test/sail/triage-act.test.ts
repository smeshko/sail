// The triage workflow's act stage, run as a script on the bindings the engine lays out, with a stub `sail` that
// records each port call and keeps the comment it was asked to post.
import { expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { withTempRepo } from '../helpers/temp-repo';

const RUN = 'FAKE-7-01M0000000000000000000000A';
const TRAIL = 'implement#1: error\n  harness: the provider answered 529 overloaded\n';

const STUB = `#!/bin/sh
if [ "$3" = get ] || [ "$3" = get-pull-request ]; then
  [ -n "$STUB_FAIL_GET" ] && { echo "get refused" >&2; exit 1; }
  if [ -n "$STUB_ITEM" ]; then echo "$STUB_ITEM"; else echo '{"labels":["needs-human"],"state":{"type":"started"}}'; fi
  exit 0
fi
echo "$*" >> "$CALLS"
if [ "$3" = comment ]; then
  cp "$6" "$CALLS.body"
  [ -n "$STUB_FAIL_COMMENT" ] && { echo "comment refused" >&2; exit 1; }
fi
[ "$3" = "$STUB_FAIL_OP" ] && { echo "$3 refused" >&2; exit 1; }
exit 0
`;

const ticket = (over: object = {}) => ({
  kind: 'ticket',
  ref: 'FAKE-7',
  title: 'T',
  url: 'u',
  stateType: 'started',
  lastRun: { runId: RUN, workflow: 'factory', status: 'failed', stopReason: 'stage_error' },
  label: 'factory',
  requeueAllowed: true,
  requeuedBefore: false,
  ...over,
});
const pr = (over: object = {}) => ticket({ kind: 'pr', ref: '12', stateType: null, ...over });
const diagnosis = (cause: string, quote = 'the provider answered 529 overloaded') => ({
  cause,
  evidence: [{ quote, from: `run ${RUN}, implement#1` }],
  nextStep: 'Take this next step.',
});

async function act(item: object, diag: object, env: Record<string, string> = {}) {
  return await withTempRepo((repo) => {
    const dir = join(repo.home, 'work');
    const bin = join(repo.home, 'bin');
    const out = join(repo.home, 'out');
    for (const d of [dir, bin, out]) mkdirSync(d);
    writeFileSync(join(bin, 'sail'), STUB);
    chmodSync(join(bin, 'sail'), 0o755);
    const files = {
      INPUT_ITEM: join(dir, 'item.json'),
      INPUT_DIAGNOSIS: join(dir, 'd.json'),
      INPUT_TRAIL: join(dir, 'trail.md'),
    };
    writeFileSync(files.INPUT_ITEM, JSON.stringify(item));
    writeFileSync(files.INPUT_DIAGNOSIS, JSON.stringify(diag));
    writeFileSync(files.INPUT_TRAIL, TRAIL);
    const calls = join(repo.home, 'calls.txt');
    const child = Bun.spawnSync(
      [join(import.meta.dir, '../../packages/sail-workflows/workflows/triage/stages/03-act/run.sh')],
      {
        cwd: repo.dir,
        env: {
          ...repo.env,
          ...files,
          ...env,
          PATH: `${bin}:${repo.env.PATH}`,
          SAIL_BUN: process.execPath,
          STAGE_OUT: out,
          CALLS: calls,
        },
      },
    );
    const stdout = child.stdout.toString().trim();
    return {
      code: child.exitCode,
      stderr: child.stderr.toString(),
      printed: stdout === '' ? null : JSON.parse(stdout.split('\n').at(-1) as string),
      calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [],
      body: existsSync(`${calls}.body`) ? readFileSync(`${calls}.body`, 'utf8') : '',
    };
  });
}

test.each([
  ['ticket', ticket(), 'ticket-source'],
  ['pr', pr(), 'codehost'],
])(
  'on a %s, each of the five causes posts a comment with the cause, quote, from, next step and marker',
  async (_kind, item, port) => {
    for (const cause of ['transient', 'code', 'review', 'workflow', 'ticket']) {
      const result = await act(item, diagnosis(cause));
      expect(result.code).toBe(0);
      expect(result.calls[0]).toStartWith(`port ${port} comment ${(item as { ref: string }).ref} --body-file `);
      expect(result.body).toContain(`Cause: ${cause}`);
      expect(result.body).toContain('"the provider answered 529 overloaded"');
      expect(result.body).toContain(`run ${RUN}, implement#1`);
      expect(result.body).toContain('Next step: Take this next step.');
      const requeued = cause === 'transient';
      expect(result.body.trimEnd()).toEndWith(`<!-- sail:triage run=${RUN} cause=${cause} requeued=${requeued} -->`);
    }
  },
);

test('a transient failure that may be requeued comments, then swaps the labels and unstarts a started ticket, in order', async () => {
  const result = await act(ticket(), diagnosis('transient'));
  expect(result.calls.map((c) => c.split(' --body-file')[0])).toEqual([
    'port ticket-source comment FAKE-7',
    'port ticket-source add-label FAKE-7 factory',
    'port ticket-source remove-label FAKE-7 needs-human',
    'port ticket-source update FAKE-7 --state unstarted',
  ]);
  expect(result.printed).toEqual({ commented: true, requeued: true, why: 'requeued' });
  expect(result.body).toContain('requeued=true');
});

test('a ticket already unstarted is requeued with no update call', async () => {
  const result = await act(ticket({ stateType: 'unstarted' }), diagnosis('transient'), {
    STUB_ITEM: JSON.stringify({ labels: ['needs-human'], state: { type: 'unstarted' } }),
  });
  expect(result.calls.length).toBe(3);
  expect(result.calls.some((c) => c.includes(' update '))).toBe(false);
});

test("a pull request's requeue goes through codehost and moves no state", async () => {
  const result = await act(pr({ label: 'factory' }), diagnosis('transient'));
  expect(result.calls.map((c) => c.split(' --body-file')[0])).toEqual([
    'port codehost comment 12',
    'port codehost add-label 12 factory',
    'port codehost remove-label 12 needs-human',
  ]);
});

test('a transient failure requeued before is commented only, saying it was already requeued once', async () => {
  const result = await act(ticket({ requeuedBefore: true }), diagnosis('transient'));
  expect(result.calls.length).toBe(1);
  expect(result.body).toContain('already requeued once');
  expect(result.body).toContain('requeued=false');
  expect(result.printed.requeued).toBe(false);
});

test('a transient failure whose run handed it over is commented only, saying so on purpose', async () => {
  const lastRun = { runId: RUN, workflow: 'factory', status: 'failed', stopReason: 'workflow_failed' };
  const result = await act(ticket({ lastRun, requeueAllowed: false }), diagnosis('transient'));
  expect(result.calls.length).toBe(1);
  expect(result.body).toContain('handed it over on purpose');
});

test('a transient failure with no readable run says no run could be read', async () => {
  const result = await act(ticket({ lastRun: null, requeueAllowed: false }), diagnosis('transient'));
  expect(result.calls.length).toBe(1);
  expect(result.body).toContain('no run could be read');
  expect(result.body).toContain('cause=transient requeued=false -->');
  expect(result.body).toContain('run=none');
});

test.each(['code', 'review', 'workflow', 'ticket'])(
  'a %s diagnosis never changes a label or a state',
  async (cause) => {
    const result = await act(ticket(), diagnosis(cause));
    expect(result.calls.length).toBe(1);
    expect(result.printed.requeued).toBe(false);
  },
);

test('a quote the trail does not hold is marked, and a transient diagnosis with no quote found is not requeued', async () => {
  const result = await act(ticket(), diagnosis('transient', 'something invented'));
  expect(result.body).toContain('"something invented"');
  expect(result.body).toContain('(not found in the trail)');
  expect(result.calls.length).toBe(1);
  expect(result.printed.why).toContain('no evidence quote');
});

test('a comment that fails exits 1 and makes no label call', async () => {
  const result = await act(ticket(), diagnosis('transient'), { STUB_FAIL_COMMENT: '1' });
  expect(result.code).toBe(1);
  expect(result.calls.length).toBe(1);
  expect(result.stderr).toContain('comment refused');
});

test('an add-label that fails stops the requeue, leaves needs-human on and says so in a correcting comment, exit 1', async () => {
  const result = await act(ticket(), diagnosis('transient'), { STUB_FAIL_OP: 'add-label' });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain('add-label refused');
  expect(result.calls.map((c) => c.split(' --body-file')[0])).toEqual([
    'port ticket-source comment FAKE-7',
    'port ticket-source add-label FAKE-7 factory',
    'port ticket-source comment FAKE-7',
  ]);
  expect(result.body).toContain('Requeue failed');
  expect(result.body).toContain('add-label refused');
  expect(result.body.trimEnd()).toEndWith(`<!-- sail:triage run=${RUN} cause=transient requeued=false -->`);
  expect(result.printed).toEqual({ commented: true, requeued: false, why: expect.stringContaining('add-label') });
});

test('an update that fails puts the labels back as they were before the correcting comment, exit 1', async () => {
  const result = await act(ticket(), diagnosis('transient'), { STUB_FAIL_OP: 'update' });
  expect(result.code).toBe(1);
  expect(result.calls.map((c) => c.split(' --body-file')[0])).toEqual([
    'port ticket-source comment FAKE-7',
    'port ticket-source add-label FAKE-7 factory',
    'port ticket-source remove-label FAKE-7 needs-human',
    'port ticket-source update FAKE-7 --state unstarted',
    'port ticket-source add-label FAKE-7 needs-human',
    'port ticket-source remove-label FAKE-7 factory',
    'port ticket-source comment FAKE-7',
  ]);
  expect(result.body).toContain('Requeue failed');
  expect(result.body).toContain('`needs-human` is back on');
  expect(result.body).toContain('requeued=false -->');
  expect(result.printed.requeued).toBe(false);
});

test.each([
  ['ticket', ticket(), 'ticket-source'],
  ['pr', pr(), 'codehost'],
])('on a %s no longer at needs-human when act reads it, nothing is posted or changed', async (_kind, item) => {
  const result = await act(item, diagnosis('transient'), {
    STUB_ITEM: JSON.stringify({ labels: ['factory'], state: { type: 'unstarted' } }),
  });
  expect(result.code).toBe(0);
  expect(result.calls).toEqual([]);
  expect(result.printed).toEqual({ commented: false, requeued: false, why: 'needs-human is no longer on it' });
});

test('a ticket a person already moved to unstarted, as act reads it, is requeued with no update call', async () => {
  const result = await act(ticket({ stateType: 'started' }), diagnosis('transient'), {
    STUB_ITEM: JSON.stringify({ labels: ['needs-human'], state: { type: 'unstarted' } }),
  });
  expect(result.calls.some((c) => c.includes(' update '))).toBe(false);
  expect(result.printed.requeued).toBe(true);
});

test('an item act cannot read exits 1 with nothing posted', async () => {
  const result = await act(ticket(), diagnosis('transient'), { STUB_FAIL_GET: '1' });
  expect(result.code).toBe(1);
  expect(result.calls).toEqual([]);
  expect(result.stderr).toContain('get refused');
});
