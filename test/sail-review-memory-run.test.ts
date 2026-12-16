// sail's own `review` workflow on the fakes (ADW-628): the judge's memory prompt proposes an entry for the `review` memory,
// and the workflow commits it on the standing memory pull request through the propose-memory stage. The other parts are
// the `test/sail-review-*-run.test.ts` files, which share `test/helpers/own-review.ts`.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJournal } from '../src/engine/journal';
import { edit, seedHarness } from './helpers/fixture';
import { oneRound, review, setUp, TARGETS } from './helpers/own-review';
import { nouls } from './helpers/own-sail';
import { withTempRepo } from './helpers/temp-repo';

const ENTRY = {
  id: 'name-the-file',
  memory: 'A finding names the file it is about.',
  source: 'ADW-628',
  when: { keywords: ['finding'] },
};

test('a review whose judge proposes an entry calls propose-memory after it, which opens sail/memory-review labelled needs-human', async () => {
  await withTempRepo(async (repo) => {
    // Every leak question the review and the proposal raise is a clear no, and every targeted finding is fixed.
    const jev = nouls({
      ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`leak-${i + 1}`, 0])),
      ...Object.fromEntries(TARGETS.map((id) => [id, 0.99])),
    });
    setUp(repo, jev);
    const sail = join(repo.dir, '.sail');
    // The committed stage has its memory prompt off until ADW-662.
    edit(sail, 'stages/judge/stage.ts', "// memoryPrompt: './memory.md',", "memoryPrompt: './memory.md',");
    const [answer] = JSON.parse(readFileSync(join(sail, 'fake', 'harness.json'), 'utf8')).judge;
    seedHarness(sail, 'judge', [{ ...answer, output: { ...answer.output, memoryEntry: ENTRY } }]);
    oneRound(repo);
    const { code, stderr, keys, dir } = await review(repo);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    expect(keys.indexOf('propose-memory#1')).toBe(keys.indexOf('judge#1') + 1);
    const proposed = readJournal(dir).entries.find((entry) => entry.key === 'propose-memory#1');
    expect(proposed?.output).toMatchObject({ outcome: 'proposed', id: ENTRY.id });
    const world = JSON.parse(readFileSync(join(repo.dir, '.sail-runs', 'fake', 'prs.json'), 'utf8'));
    const pulls = world.pullRequests.filter((pr: { head: string }) => pr.head === 'sail/memory-review');
    expect(pulls).toHaveLength(1);
    expect(pulls[0].labels).toEqual(['needs-human']);
    expect(repo.git('show', 'sail/memory-review:.sail/memory/review.yaml')).toContain(`"${ENTRY.id}"`);
  });
}, 120_000);
