// agreementKey(): which fields of a typed output count for agreement. Groom's Decision shape is rebuilt here.
import { expect, test } from 'bun:test';
import { z } from 'zod';
import { agreementKey, agrees } from '../../src/engine/agreement';

const Action = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('related'), to: z.string(), reason: z.string() }),
  z.object({ kind: z.literal('merge'), into: z.string(), absorb: z.array(z.string()), description: z.string() }),
  z.object({ kind: z.literal('duplicate'), of: z.string() }),
]);
const Decision = z.object({
  summary: z.string(),
  actions: z.array(Action),
  questions: z.array(z.object({ text: z.string() })).max(2),
});
const schema = z.toJSONSchema(Decision, { target: 'draft-07', io: 'input' }) as Record<string, unknown>;

const base = {
  summary: 'one',
  actions: [
    { kind: 'merge', into: 'ADW-1', absorb: ['ADW-2', 'ADW-3'], description: 'long text' },
    { kind: 'related', to: 'ADW-9', reason: 'because' },
  ],
  questions: [{ text: 'which?' }],
};
const keyOf = (o: unknown) => agreementKey(schema, o).key;

test('outputs with equal kinds, targets and question count but different free text have equal keys', () => {
  const other = {
    summary: 'completely different',
    actions: [
      { kind: 'merge', into: 'ADW-1', absorb: ['ADW-2', 'ADW-3'], description: 'other text' },
      { kind: 'related', to: 'ADW-9', reason: 'else' },
    ],
    questions: [{ text: 'who?' }],
  };
  expect(keyOf(other)).toBe(keyOf(base));
});

test('a changed kind, target, absorb set or question count changes the key, a reordering does not', () => {
  const k = keyOf(base);
  const withAction = (i: number, patch: object) => ({
    ...base,
    actions: base.actions.map((a, j) => (j === i ? { ...a, ...patch } : a)),
  });
  expect(keyOf(withAction(1, { kind: 'duplicate', of: 'ADW-9' }))).not.toBe(k);
  expect(keyOf(withAction(1, { to: 'ADW-10' }))).not.toBe(k);
  expect(keyOf(withAction(0, { absorb: ['ADW-2'] }))).not.toBe(k);
  expect(keyOf(withAction(0, { absorb: ['ADW-3', 'ADW-2'] }))).toBe(k);
  expect(keyOf({ ...base, questions: [] })).not.toBe(k);
  expect(keyOf({ ...base, actions: [...base.actions].reverse() })).toBe(k);
});

test('the fields of a Decision holding a merge and a related action', () => {
  expect(agreementKey(schema, base).fields).toEqual([
    'actions.length',
    'actions[].absorb.length',
    'actions[].absorb[]',
    'actions[].into',
    'actions[].kind',
    'actions[].to',
    'questions.length',
  ]);
});

test('a verdict enum and a finding id are in the key, a boolean and a number are not', () => {
  const review = z.object({
    verdict: z.enum(['approve', 'reject']),
    findings: z.array(z.object({ id: z.string(), note: z.string(), blocking: z.boolean(), line: z.number() })),
  });
  const s = z.toJSONSchema(review, { target: 'draft-07', io: 'input' }) as Record<string, unknown>;
  const a = agreementKey(s, { verdict: 'approve', findings: [{ id: 'R1', note: 'x', blocking: true, line: 3 }] });
  const b = agreementKey(s, { verdict: 'approve', findings: [{ id: 'R1', note: 'y', blocking: false, line: 9 }] });
  const c = agreementKey(s, { verdict: 'reject', findings: [{ id: 'R1', note: 'x', blocking: true, line: 3 }] });
  const d = agreementKey(s, { verdict: 'approve', findings: [{ id: 'R2', note: 'x', blocking: true, line: 3 }] });
  expect(a.key).toBe(b.key);
  expect(a.key).not.toBe(c.key);
  expect(a.key).not.toBe(d.key);
  expect(a.fields).toEqual(['findings.length', 'findings[].id', 'verdict']);
});

test('outcomes that differ never agree, and two errors with no output agree', () => {
  const k = keyOf(base);
  expect(agrees({ outcome: 'done', key: k }, { outcome: 'blocked', key: k })).toBe(false);
  const none = agreementKey(schema, undefined).key;
  expect(agrees({ outcome: 'error', key: none }, { outcome: 'error', key: none })).toBe(true);
});

test('a union is read as the branch its value belongs to, whatever the type of the value', () => {
  const Level = z.enum(['low', 'high']);
  const union = z.object({
    v: z.union([z.null(), z.boolean(), z.number(), z.array(Level), z.object({ level: Level }), z.string()]),
  });
  const json = z.toJSONSchema(union, { target: 'draft-07', io: 'input' }) as Record<string, unknown>;
  const fields = (v: unknown) => agreementKey(json, { v }).fields;
  expect(fields(['low', 'high'])).toEqual(['v.length', 'v[]']);
  expect(fields({ level: 'low' })).toEqual(['v.level']);
  for (const free of [null, true, 3, 'free text']) expect(fields(free)).toEqual([]);
  const keyed = (v: unknown) => agreementKey(json, { v }).key;
  expect(keyed({ level: 'low' })).not.toBe(keyed({ level: 'high' }));
  expect(keyed('one text')).toBe(keyed('another'));
});

test('a $ref is followed to its definition, and one that leads nowhere compares nothing', () => {
  const schema = (ref: string) => ({
    type: 'object',
    properties: { v: { $ref: ref } },
    definitions: { Level: { enum: ['low', 'high'] } },
  });
  const fields = (ref: string) => agreementKey(schema(ref), { v: 'low' }).fields;
  expect(fields('#/definitions/Level')).toEqual(['v']);
  expect(fields('#/definitions/Gone')).toEqual([]);
  expect(fields('https://example.com/level.json')).toEqual([]);
});
