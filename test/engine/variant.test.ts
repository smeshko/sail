// parseVariant(), variantProblems(), applyVariant() and formatVariant(): what side B of a comparison changes.
import { expect, test } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import type { ProjectConfig } from '../../src/engine/config';
import { applyVariant, formatVariant, parseVariant, type Variant, variantProblems } from '../../src/engine/variant';
import type { AgentStep, Effort } from '../../src/sdk/steps';

const step = {
  kind: 'agent',
  name: 'decide',
  consumes: {},
  produces: {},
  prompt: 'prompt.md',
  output: z.object({}),
  model: 'default',
  effort: 'high',
  permissions: { read: ['**'], tools: ['WebFetch', 'linear:get_issue'] },
  budget: { maxTurns: 3 },
} as unknown as AgentStep;
const config = { models: { default: 'claude-opus-5-5', fast: 'claude-sonnet-5-5' } } as unknown as ProjectConfig;

test('a variant of four keys parses, the prompt made absolute', () => {
  expect(parseVariant('model=fast,effort=low,tools=-WebFetch,tools=+linear:get_issue,prompt=./v.md', '/work')).toEqual({
    model: 'fast',
    effort: 'low',
    tools: { add: ['linear:get_issue'], remove: ['WebFetch'] },
    prompt: '/work/v.md',
  });
});

test('an unknown key, an empty value, a repeated key, a bare tool and an empty variant are refused naming the part', () => {
  for (const [text, part] of [
    ['colour=red', 'colour=red'],
    ['model=', 'model='],
    ['model=a,model=b', 'model=b'],
    ['tools=Bash', 'tools=Bash'],
    ['', 'empty'],
  ] as const) {
    const parsed = parseVariant(text, '/work');
    expect('refused' in parsed && parsed.refused.includes(part)).toBe(true);
  }
});

test('variantProblems names an undefined alias, a bad effort, tools=-Bash, a removal the list lacks and a missing prompt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'variant-'));
  const variant: Variant = {
    model: 'nope',
    effort: 'huge' as Effort,
    tools: { add: [], remove: ['Bash', 'Grep'] },
    prompt: join(dir, 'missing.md'),
  };
  const problems = variantProblems(variant, step, config);
  expect(problems).toHaveLength(5);
  expect(problems[0]).toContain("'nope'");
  expect(problems[1]).toContain("'huge'");
  expect(problems[2]).toContain('governed by the step');
  expect(problems[3]).toContain('WebFetch, linear:get_issue');
  expect(problems[4]).toContain('missing.md');
  writeFileSync(join(dir, 'ok.md'), 'x');
  expect(variantProblems({ model: 'fast', prompt: join(dir, 'ok.md') }, step, config)).toEqual([]);
});

test('applyVariant changes the four fields and leaves the other fields and the original step as they were', () => {
  const applied = applyVariant(
    step,
    { model: 'fast', effort: 'low', tools: { add: ['X'], remove: ['WebFetch'] } },
    '/work/v.md',
  );
  expect({
    model: applied.model,
    effort: applied.effort,
    prompt: applied.prompt,
    tools: applied.permissions.tools,
  }).toEqual({
    model: 'fast',
    effort: 'low',
    prompt: '/work/v.md',
    tools: ['linear:get_issue', 'X'],
  });
  expect(applied.budget).toEqual(step.budget);
  expect(applied.permissions.read).toEqual(['**']);
  expect({ model: step.model, effort: step.effort, prompt: step.prompt, tools: step.permissions.tools }).toEqual({
    model: 'default',
    effort: 'high',
    prompt: 'prompt.md',
    tools: ['WebFetch', 'linear:get_issue'],
  });
});

test('formatVariant prints the canonical text', () => {
  expect(formatVariant({ effort: 'low', model: 'fast', tools: { add: ['A'], remove: ['B'] } })).toBe(
    'model=fast,effort=low,tools=+A,tools=-B',
  );
});
