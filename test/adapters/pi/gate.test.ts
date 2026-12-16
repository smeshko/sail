// The gate every tool call of a pi session passes before it runs: the extension's tool_call hook answers with the
// permission engine's verdict, a block with the reason the model reads, and each denial is reported with its rule.
import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Denial } from '../../../src/adapters/claude-code/tool-call';
import { createGate, gateExtension, type PiToolCall } from '../../../src/adapters/pi/gate';
import { bashEnv, createBashRunner } from '../../../src/adapters/pi/process';
import type { DecideContext } from '../../../src/engine/permissions';
import type { Permissions } from '../../../src/engine/permissions/types';

const base = mkdtempSync(join(tmpdir(), 'sail-pi-gate-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const work = join(base, 'checkout', 'work');
const stageIn = join(base, 'in');
const stageOut = join(base, 'out');
for (const dir of [join(work, 'src'), join(work, 'docs'), stageIn, stageOut]) mkdirSync(dir, { recursive: true });
writeFileSync(join(work, 'README.md'), '# Readme\n');
writeFileSync(join(work, 'src', 'a.ts'), 'a\n');

const CTX: DecideContext = { worktree: work, stageIn, stageOut, env: { STAGE_IN: stageIn, STAGE_OUT: stageOut } };
const STEP: Permissions = { read: ['**'], write: ['$STAGE_OUT/**'], commands: ['git status', 'ls *'] };

function gate(permissions: Permissions = STEP, ctx: DecideContext = CTX) {
  const denials: [string, Denial][] = [];
  const made = createGate({ permissions, ctx, onDenied: (id, denial) => denials.push([id, denial]) });
  return { ...made, denials };
}

const call = (toolName: string, input: unknown, toolCallId = 'c1'): PiToolCall => ({ toolCallId, toolName, input });

test('a bash command outside permissions.commands is blocked under commands, and onDenied is told', () => {
  const g = gate();
  const verdict = g.toolCall(call('bash', { command: 'rm file' }));
  expect({ verdict, denials: g.denials }).toEqual({
    verdict: { block: true, reason: expect.stringContaining('rm') },
    denials: [
      ['c1', { tool: 'bash', rule: 'commands', permissions: { commands: STEP.commands }, reason: expect.any(String) }],
    ],
  });
  expect(g.denials[0]?.[1].reason).toBe(verdict && 'reason' in verdict ? verdict.reason : '');
});

test('a bash command inside permissions.commands is allowed and reports nothing', () => {
  const g = gate();
  expect({ verdict: g.toolCall(call('bash', { command: 'git status' })), denials: g.denials }).toEqual({
    verdict: undefined,
    denials: [],
  });
});

test('a write to a path outside permissions.write is blocked under write', () => {
  const g = gate();
  const verdict = g.toolCall(call('write', { path: join(work, 'src', 'a.ts'), content: 'x' }, 'c2'));
  expect(verdict?.block).toBe(true);
  expect(g.denials.map(([id, denial]) => [id, denial.tool, denial.rule, denial.permissions])).toEqual([
    ['c2', 'write', 'write', { write: STEP.write }],
  ]);
});

test('a write inside $STAGE_OUT is allowed', () => {
  const g = gate();
  expect(g.toolCall(call('write', { path: join(stageOut, 'spec.md'), content: 'x' }))).toBeUndefined();
});

test('a read of a file: URL is blocked, though read allows **, since pi opens the absolute path it names', () => {
  const g = gate();
  const verdict = g.toolCall(call('read', { path: 'file:///etc/passwd' }, 'c6'));
  expect(verdict).toEqual({
    block: true,
    reason: "can't be checked: read of file:///etc/passwd: a file: URL is not allowed, name the path itself",
  });
  expect(g.denials.map(([id, denial]) => [id, denial.tool, denial.rule])).toEqual([['c6', 'read', 'read']]);
});

test('a bash command sent to the background is blocked with refusedCommand’s reason', () => {
  const g = gate({ ...STEP, commands: ['sleep *'] });
  const verdict = g.toolCall(call('bash', { command: 'sleep 9 &' }, 'c3'));
  expect(verdict).toEqual({
    block: true,
    reason: "can't be checked: a command run in the background with & can outlive the session",
  });
  expect(g.denials.map(([, denial]) => denial.rule)).toEqual(['commands']);
});

test('an unknown tool is blocked under tools, and submit is always allowed', () => {
  const g = gate();
  const unknown = g.toolCall(call('web_fetch', { url: 'http://example.com' }, 'c4'));
  const submit = g.toolCall(call('submit', { outcome: 'done' }, 'c5'));
  expect({ unknown, submit, denials: g.denials.map(([id, denial]) => [id, denial.rule]) }).toEqual({
    unknown: { block: true, reason: "can't be checked: web_fetch is no tool the gate knows" },
    submit: undefined,
    denials: [['c4', 'tools']],
  });
});

test('a grep of a folder no read glob covers is blocked under read, and one a folder glob covers is allowed', () => {
  const g = gate({ ...STEP, read: ['src/**', 'README.md'] });
  const uncovered = g.toolCall(call('grep', { pattern: 'x', path: 'docs' }, 'c6'));
  const covered = g.toolCall(call('grep', { pattern: 'x', path: join(work, 'src') }, 'c7'));
  expect({ covered, blocked: uncovered?.block, rules: g.denials.map(([id, denial]) => [id, denial.rule]) }).toEqual({
    covered: undefined,
    blocked: true,
    rules: [['c6', 'read']],
  });
});

test('a grep of the workspace is blocked when a ! read glob excludes some of it (review R3)', () => {
  const g = gate({ ...STEP, read: ['**', '!docs/**'] });
  expect(g.toolCall(call('grep', { pattern: 'x' }, 'c6'))?.block).toBe(true);
  expect(g.toolCall(call('grep', { pattern: 'x', path: 'src' }, 'c7'))).toBeUndefined();
});

test('a gate whose call directories are not all set blocks every call', () => {
  const g = gate(STEP, { ...CTX, stageOut: '' });
  const verdict = g.toolCall(call('read', { path: join(work, 'README.md') }, 'c8'));
  expect({ verdict, rule: g.denials[0]?.[1].rule }).toEqual({
    verdict: { block: true, reason: "read: can't be decided: the call's directories aren't all set" },
    rule: 'read',
  });
});

test('a listener that throws does not turn a block into an allow', () => {
  const g = createGate({
    permissions: STEP,
    ctx: CTX,
    onDenied: () => {
      throw new Error('listener broke');
    },
  });
  expect(g.toolCall(call('bash', { command: 'rm file' }))?.block).toBe(true);
});

test('a call whose input throws when read is blocked under tools, naming why', () => {
  const g = gate();
  const input = new Proxy(
    {},
    {
      get: () => {
        throw new Error('unreadable');
      },
    },
  );
  const verdict = g.toolCall(call('bash', input, 'c9'));
  expect({ verdict, rule: g.denials[0]?.[1].rule }).toEqual({
    verdict: { block: true, reason: "bash: can't be decided: unreadable" },
    rule: 'tools',
  });
});

test('the extension registers the tool_call hook, which answers with the gate’s verdict', () => {
  const g = gate();
  const hooks: [string, (event: PiToolCall) => unknown][] = [];
  gateExtension(g)({ on: (event, handler) => hooks.push([event, handler]) });
  expect(hooks.map(([event]) => event)).toEqual(['tool_call']);
  expect(hooks[0]?.[1](call('bash', { command: 'git status' }))).toBeUndefined();
  expect(hooks[0]?.[1](call('bash', { command: 'rm file' }))).toEqual({ block: true, reason: expect.any(String) });
});

// The scratch folder: `$TMPDIR`, open to every tool under write: ['$STAGE_OUT/**'], and nothing beside it.
const scratch = join(base, 'tmp');
mkdirSync(scratch, { recursive: true });
const SCRATCH_CTX: DecideContext = {
  ...CTX,
  scratch,
  env: { ...CTX.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch },
};
const SCRATCH_STEP: Permissions = { read: [], write: ['$STAGE_OUT/**'], commands: ['*'] };

test('on pi the scratch folder takes write, edit, read and a shell redirection or tee to it, under write $STAGE_OUT only', () => {
  const g = gate(SCRATCH_STEP, SCRATCH_CTX);
  const file = join(scratch, 'notes.log');
  const verdicts = [
    g.toolCall(call('write', { path: file, content: 'x' })),
    g.toolCall(call('edit', { path: file, edits: [{ oldText: 'x', newText: 'y' }] })),
    g.toolCall(call('read', { path: file })),
    g.toolCall(call('bash', { command: 'mktemp' })),
    g.toolCall(call('bash', { command: `echo hi > ${scratch}/tmp.Ab12` })),
    g.toolCall(call('bash', { command: 'echo hi | tee "$TMPDIR/run.log"' })),
  ];
  expect(verdicts).toEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
  expect(g.denials).toEqual([]);
});

test('on pi a write to /tmp/notes.log is blocked under write, and with no TMPDIR in the context so is one where the scratch folder would be', () => {
  const withScratch = gate(SCRATCH_STEP, SCRATCH_CTX);
  const without = gate(SCRATCH_STEP, CTX);
  expect([
    withScratch.toolCall(call('write', { path: '/tmp/notes.log', content: 'x' }))?.block,
    without.toolCall(call('write', { path: join(scratch, 'notes.log'), content: 'x' }))?.block,
  ]).toEqual([true, true]);
  expect([withScratch.denials[0]?.[1].rule, without.denials[0]?.[1].rule]).toEqual(['write', 'write']);
});

test('on pi, mktemp in one command and a write to the path it printed in the next are both allowed, and the file is in the scratch folder; the one-command form stays blocked', async () => {
  const g = gate(SCRATCH_STEP, SCRATCH_CTX);
  const runner = createBashRunner({ env: bashEnv(SCRATCH_CTX.env, { PATH: process.env.PATH }) });
  const run = async (command: string) => {
    let text = '';
    const { exitCode } = await runner.operations.exec(command, work, { onData: (data) => (text += data.toString()) });
    return { exitCode, text: text.trim() };
  };
  try {
    expect(g.toolCall(call('bash', { command: 'mktemp' }))).toBeUndefined();
    const made = await run('mktemp');
    expect(made.exitCode).toBe(0);
    expect(realpathSync(dirname(made.text))).toBe(realpathSync(scratch));
    expect(g.toolCall(call('bash', { command: `echo ok > ${made.text}` }))).toBeUndefined();
    await run(`echo ok > ${made.text}`);
    expect(readFileSync(made.text, 'utf8')).toBe('ok\n');
    expect(g.toolCall(call('write', { path: made.text, content: 'x' }))).toBeUndefined();
    const one = g.toolCall(call('bash', { command: 'f=$(mktemp); echo ok > "$f"' }));
    expect(one).toEqual({ block: true, reason: expect.stringContaining("can't be resolved before it runs") });
    expect(g.denials.map(([, denial]) => denial.rule)).toEqual(['write']);
  } finally {
    await runner.reap();
  }
});
