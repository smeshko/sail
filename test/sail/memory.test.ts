// This repository's own memories (ADW-610): the judge and groom's decide name theirs, every memory file reads as
// valid, and the files are gate files.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { registerSail } from '../../src/engine/definitions';
import { readMemory } from '../../src/engine/memory';
import { agentKind } from '../../src/kinds/agent';
import type { AgentStep } from '../../src/sdk/steps';

const ROOT = join(import.meta.dir, '../..');
const SAIL = join(ROOT, '.sail');

async function stepOf(path: string, name: string): Promise<AgentStep> {
  registerSail();
  const module = (await import(join(ROOT, path))) as Record<string, AgentStep>;
  const step = module[name];
  if (step === undefined) throw new Error(`${path} exports no ${name}`);
  return step;
}

test("review's judge names the memory 'review' and consumes the pull request's diff.patch", async () => {
  const judge = await stepOf('packages/sail-workflows/stages/judge/stage.ts', 'judge');
  expect(judge.memory).toBe('review');
  expect(judge.consumes.diff).toMatchObject({ kind: 'file', name: 'diff.patch' });
});

test("groom's decide names the memory 'groom'", async () => {
  const decide = await stepOf('packages/sail-workflows/workflows/groom/stages/05-decide/stage.ts', 'decide');
  expect(decide.memory).toBe('groom');
});

test('every memory file of the repository reads as valid, and review and groom have one', () => {
  const names = readdirSync(join(ROOT, '.sail', 'memory'))
    .filter((name) => name.endsWith('.yaml'))
    .map((name) => name.slice(0, -'.yaml'.length));
  expect(names).toEqual(expect.arrayContaining(['review', 'groom']));
  for (const name of names) {
    const read = readMemory(SAIL, name);
    expect(read).not.toHaveProperty('message');
  }
});

test.each([
  ['packages/sail-workflows/stages/judge/stage.ts', 'judge', 'packages/sail-workflows/stages/judge'],
  [
    'packages/sail-workflows/workflows/groom/stages/05-decide/stage.ts',
    'decide',
    'packages/sail-workflows/workflows/groom/stages/05-decide',
  ],
])('%s names ./memory.md, which asks for memoryEntry, and agentKind accepts the step', async (path, name, folder) => {
  const step = await stepOf(path, name);
  expect(step.memoryPrompt).toBe('./memory.md');
  const rules = readFileSync(join(ROOT, folder, 'memory.md'), 'utf8');
  expect(rules).toContain('memoryEntry');
  expect(rules).not.toContain('"entry": null');
  const schema = z.toJSONSchema(step.output, { target: 'draft-07', io: 'input' }) as {
    type?: string;
    properties?: Record<string, unknown>;
  };
  expect(schema.type).toBe('object');
  expect(schema.properties).not.toHaveProperty('memoryEntry');
  expect(agentKind.problems(step)).toEqual([]);
});

test("groom's settings.json holds the leakYes the propose-memory stage takes", () => {
  const settings = JSON.parse(readFileSync(join(SAIL, 'workflows/groom/settings.json'), 'utf8'));
  expect(settings.leakYes).toBe(0.65);
});
