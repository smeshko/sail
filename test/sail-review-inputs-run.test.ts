// sail's own `review` workflow, end to end through the CLI on the fakes: `sail '#7' --workflow review` in a temporary repository that holds a copy of the repository's own `.sail/`, its ports all fake and, where a case seeds one, a fake Jev. The other parts are the `test/sail-review-*-run.test.ts` files, which share `test/helpers/own-review.ts`.
// This part covers what `commits#1` and each reviewer are given: their files and permissions.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJournal } from '../src/engine/journal';
import { review, setUp } from './helpers/own-review';
import { withTempRepo } from './helpers/temp-repo';

const LENSES = ['requirements', 'architecture', 'bugs', 'tests', 'conventions'];

test('a review run calls commits#1 before any reviewer, and commits.txt holds the commit subject', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const { code, dir, keys } = await review(repo);
    expect(code).toBe(0);
    const entry = readJournal(dir).entries.find((each) => each.key === 'commits#1');
    expect(entry?.outcome).toBe('passed');
    const first = Math.min(...LENSES.map((lens) => keys.indexOf(`review-${lens}#1`)));
    expect(keys.indexOf('commits#1')).toBeGreaterThanOrEqual(0);
    expect(keys.indexOf('commits#1')).toBeLessThan(first);
    const folder = readdirSync(dir).find((name) => name.endsWith('-commits')) ?? '';
    expect(readFileSync(join(dir, folder, 'call-1', 'out', 'commits.txt'), 'utf8')).toContain('the pull request');
  });
}, 120_000);

test.each(LENSES)(
  'review-%s runs without a shell, reads diff.patch and commits.txt, and names no git or test command',
  async (lens) => {
    await withTempRepo(async (repo) => {
      setUp(repo);
      const { code, dir } = await review(repo);
      expect(code).toBe(0);
      const { stages } = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
      expect(stages[`review-${lens}`].permissions.commands).toEqual([]);
      const folder = readdirSync(dir).find((name) => name.endsWith(`-review-${lens}`)) ?? '';
      const prompt = readFileSync(join(dir, folder, 'call-1', 'prompt.md'), 'utf8');
      expect(prompt).toMatch(/\/in\/diff\.patch|diff\.patch/);
      expect(prompt).toMatch(/commits\.txt/);
      for (const banned of ['git diff', 'git log', 'git grep', 'bun run test']) expect(prompt).not.toContain(banned);
      expect(readdirSync(join(dir, folder, 'call-1', 'in'))).not.toContain('base.json');
    });
  },
  120_000,
);
