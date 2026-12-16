// sail's own `groom` workflow, end to end through the CLI on the fakes: `sail FAKE-2 --workflow groom` in a temporary
// repository that holds a copy of the repository's own `.sail/`, its ports all fake (.sail/fake/*.json). The other parts are
// `test/groom-*-run.test.ts`, which share `test/helpers/groom-fixture.ts`.
// This part covers a planner's question that gets a corrective try.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { readEvents } from '../src/events/consumers/ndjson';
import { seedHarness } from './helpers/fixture';
import { GROOM_RUN, onlyRun, question, writeGroomRepo } from './helpers/groom-fixture';
import { runCaptured } from './helpers/run-captured';
import { withTempRepo } from './helpers/temp-repo';

/** The `output:invalid` events of the run for `key`. */
const invalidFor = (repoDir: string, key: string) =>
  readEvents(onlyRun(repoDir)).filter((event) => event.type === 'output:invalid' && event.key === key);

const fault = question('Count reused calls?');

test.each([
  ['an ask with no question mark', { ...fault, ask: 'Count reused calls' }],
  ['one option', { ...fault, options: fault.options.slice(0, 1) }],
  [
    'five options',
    { ...fault, options: [...fault.options, ...['a', 'b', 'c'].map((option) => ({ option, means: option }))] },
  ],
  ['no cite', { ...fault, cites: [] }],
  ['a cite with no line', { ...fault, cites: ['src/cli/commands/show.ts'] }],
])(
  'a question with %s gets a corrective try',
  async (_, malformedQuestion) => {
    await withTempRepo(async (repo) => {
      const sailDir = writeGroomRepo(repo);
      const [answer] = JSON.parse(readFileSync(join(sailDir, 'fake', 'harness.json'), 'utf8')).questions;
      const malformed = { ...answer, output: { questions: [malformedQuestion] } };
      const valid = { ...answer, output: { questions: [question('Count reused calls?')] } };
      seedHarness(sailDir, 'questions', [malformed, valid]);
      const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
      expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

      expect(invalidFor(repo.dir, 'questions#1')).toHaveLength(1);
      const entry = readJournal(onlyRun(repo.dir)).entries.find((each) => each.key === 'questions#1');
      expect(entry?.output).toEqual({ questions: [question('Count reused calls?')] });
    });
  },
  120_000,
);

test('a question whose recommendation is not among its options gets a corrective try', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    const [answer] = JSON.parse(readFileSync(join(sailDir, 'fake', 'harness.json'), 'utf8')).questions;
    const wrong = { ...answer, output: { questions: [{ ...question('Count reused calls?'), recommend: 'neither' }] } };
    const valid = { ...answer, output: { questions: [question('Count reused calls?')] } };
    seedHarness(sailDir, 'questions', [wrong, valid]);
    const { code } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect(code).toBe(EXIT_OK);
    expect(invalidFor(repo.dir, 'questions#1')).toHaveLength(1);
  });
}, 120_000);

test('a decision with three questions gets a corrective try', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    const [answer] = JSON.parse(readFileSync(join(sailDir, 'fake', 'harness.json'), 'utf8')).decide;
    const three = {
      ...answer,
      output: { ...answer.output, questions: ['A?', 'B?', 'C?'].map((ask) => question(ask)) },
    };
    const two = { ...answer, output: { ...answer.output, questions: ['A?', 'B?'].map((ask) => question(ask)) } };
    seedHarness(sailDir, 'decide', [three, two]);
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    expect(invalidFor(repo.dir, 'decide#1')).toHaveLength(1);
    const entry = readJournal(onlyRun(repo.dir)).entries.find((each) => each.key === 'decide#1');
    expect((entry?.output as { questions: unknown[] } | undefined)?.questions).toHaveLength(2);
  });
}, 120_000);
