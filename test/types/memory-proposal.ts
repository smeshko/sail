// A call's files may hold `memory-proposal.json`, which an agent step with a memory prompt leaves only when it proposed an
// entry. test/types/expect-error.test.ts proves that each directive's line fails with the code it names.
import { agent, file, workflow, z } from 'sail';
import { ticket } from 'sail/intakes';

/** Marks a value as read, so a case can be one expression. */
declare function read(...values: unknown[]): void;

const note = agent('note', {
  prompt: './prompt.md',
  consumes: { brief: file('brief.md') },
  output: z.object({ summary: z.string() }),
  memory: 'review',
  memoryPrompt: './memory.md',
  permissions: { read: ['**'], write: [], commands: [] },
  budget: { maxTurns: 10, maxUsd: 1, maxMinutes: 5 },
});

workflow('remember', { intake: ticket }, async (run) => {
  const result = await run.stage(note, { brief: run.intake.files['brief.md'] });
  if (result.outcome === 'done') {
    const proposal = result.files['memory-proposal.json'];
    if (proposal !== undefined) read(proposal.name);
    // @ts-expect-error TS2532: the proposal file is there only when an entry was proposed
    read(result.files['memory-proposal.json'].name);
  }
  return 'done';
});
