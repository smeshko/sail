// This repository's own memories (ADW-610): the judge and groom's decide name theirs, every memory file reads as
// valid, and the files are gate files.
import { expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { registerSail } from '../../src/engine/definitions';
import { readMemory } from '../../src/engine/memory';
import type { AgentStep } from '../../src/sdk/steps';

const ROOT = join(import.meta.dir, '../..');
const SAIL = join(ROOT, '.sail');

async function stepOf(path: string, name: string): Promise<AgentStep> {
  registerSail();
  const module = (await import(join(SAIL, path))) as Record<string, AgentStep>;
  const step = module[name];
  if (step === undefined) throw new Error(`${path} exports no ${name}`);
  return step;
}

test("review's judge names the memory 'review' and consumes the pull request's diff.patch", async () => {
  const judge = await stepOf('workflows/review/stages/11-judge/stage.ts', 'judge');
  expect(judge.memory).toBe('review');
  expect(judge.consumes.diff).toMatchObject({ kind: 'file', name: 'diff.patch' });
});

test("groom's decide names the memory 'groom'", async () => {
  const decide = await stepOf('workflows/groom/stages/05-decide/stage.ts', 'decide');
  expect(decide.memory).toBe('groom');
});

test('every memory file of the repository reads as valid, and review and groom have one', () => {
  const names = readdirSync(join(SAIL, 'memory'))
    .filter((name) => name.endsWith('.yaml'))
    .map((name) => name.slice(0, -'.yaml'.length));
  expect(names).toEqual(expect.arrayContaining(['review', 'groom']));
  for (const name of names) {
    const read = readMemory(SAIL, name);
    expect(read).not.toHaveProperty('message');
  }
});
