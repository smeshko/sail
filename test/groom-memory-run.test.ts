// sail's own `groom` workflow on the fakes (ADW-628): decide's memory prompt proposes an entry for the `groom` memory, and
// the workflow commits it on the standing memory pull request through the propose-memory stage.
import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { readStatus } from '../src/engine/run-dir';
import { edit } from './helpers/fixture';
import { GROOM_RUN, onlyRun, writeGroomRepo } from './helpers/groom-fixture';
import { runCaptured } from './helpers/run-captured';
import { withTempRepo } from './helpers/temp-repo';

const ENTRY = {
  id: 'route-prose',
  memory: 'A ticket that is prose only is a chore.',
  source: 'ADW-628',
  when: { keywords: ['prose'] },
};

test('a groom run whose decide proposes an entry calls propose-memory, which commits it on sail/memory-groom and opens a pull request labelled needs-human', async () => {
  await withTempRepo(async (repo) => {
    const sail = writeGroomRepo(repo);
    // The committed stage has its memory prompt off until ADW-662.
    edit(
      sail,
      'workflows/groom/stages/05-decide/stage.ts',
      "// memoryPrompt: './memory.md',",
      "memoryPrompt: './memory.md',",
    );
    // Every leak and sameness question a proposal raises is a clear no.
    const jevPath = join(sail, 'fake', 'jev.json');
    const jev = JSON.parse(readFileSync(jevPath, 'utf8')) as { answers: Record<string, unknown> };
    for (let i = 1; i <= 8; i++) jev.answers[`leak-${i}`] = { type: 'noul', noul: 0.05 };
    writeFileSync(jevPath, JSON.stringify(jev));
    const harnessPath = join(sail, 'fake', 'harness.json');
    const harness = JSON.parse(readFileSync(harnessPath, 'utf8'));
    harness.decide[0].output.memoryEntry = ENTRY;
    writeFileSync(harnessPath, JSON.stringify(harness));
    repo.git('add', '.sail');
    repo.git('commit', '-q', '-m', 'seed a proposal');
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    const dir = onlyRun(repo.dir);
    expect(readStatus(dir)).toEqual({ status: 'completed' });
    const keys = readJournal(dir).entries.map((entry) => entry.key);
    expect(keys.indexOf('propose-memory#1')).toBe(keys.indexOf('decide#1') + 1);
    const proposed = readJournal(dir).entries.find((entry) => entry.key === 'propose-memory#1');
    expect(proposed?.output).toMatchObject({ outcome: 'proposed', id: 'route-prose' });
    const world = JSON.parse(readFileSync(join(repo.dir, '.sail-runs', 'fake', 'prs.json'), 'utf8'));
    const pulls = world.pullRequests.filter((pr: { head: string }) => pr.head === 'sail/memory-groom');
    expect(pulls).toHaveLength(1);
    expect(pulls[0].labels).toEqual(['needs-human']);
    expect(repo.git('show', 'sail/memory-groom:.sail/memory/groom.yaml')).toContain('id: "route-prose"');
  });
}, 120_000);
