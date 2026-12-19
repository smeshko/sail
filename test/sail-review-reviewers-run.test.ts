// sail's own `review` workflow, end to end through the CLI on the fakes: `sail '#7' --workflow review` in a temporary repository that holds a copy of the repository's own `.sail/`, its ports all fake and, where a case seeds one, a fake Jev. The other parts are the `test/sail-review-*-run.test.ts` files, which share `test/helpers/own-review.ts`.
// This part covers what the reviewers are asked and run on: their findings and nits, their models, and the conventions each stage gets.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJournal } from '../src/engine/journal';
import { readEvents } from '../src/events/consumers/ndjson';
import { seedHarness } from './helpers/fixture';
import { callInput, conventionsOf, pullRequest, review, seed, setUp } from './helpers/own-review';
import { OWN_SAIL } from './helpers/own-sail';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

test('every reviewer is asked for medium and above, and up to three nits', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const { code, stderr, dir } = await review(repo);
    expect({ code, stderr: code === 0 ? '' : stderr }).toEqual({ code: 0, stderr: '' });
    for (const lens of ['requirements', 'architecture', 'bugs', 'tests', 'conventions']) {
      const folder = readdirSync(dir).find((name) => name.replace(/^\d+-/, '') === `review-${lens}`);
      const prompt = readFileSync(join(dir, folder ?? '', 'call-1', 'prompt.md'), 'utf8');
      expect(prompt).toContain('`medium` for one with a\nnarrow trigger or that will cost the next change');
      expect(prompt).toContain('Report only `high` and `medium` findings');
      expect(prompt).toContain('up to three');
      expect(prompt).not.toContain('`low` for the rest');
    }
  });
}, 120_000);

/** Seeds `review-conventions` with `nits` and no findings. */
function seedNits(repo: TempRepo, count: number): void {
  const sail = join(repo.dir, '.sail');
  const harness = JSON.parse(readFileSync(join(sail, 'fake/harness.json'), 'utf8'));
  const answer = harness['review-conventions'][0];
  answer.output.nits = Array.from({ length: count }, (_, i) => ({ file: 'notes.txt', title: `nit ${i}`, detail: 'y' }));
  seedHarness(sail, 'review-conventions', [answer]);
}

test('a reviewer that names four nits is rejected', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    seedNits(repo, 4);
    const { code, dir } = await review(repo);
    expect(code).not.toBe(0);
    const folder = readdirSync(dir).find((name) => name.replace(/^\d+-/, '') === 'review-conventions');
    const result = JSON.parse(readFileSync(join(dir, folder ?? '', 'call-1', 'result.json'), 'utf8'));
    expect(result.outcome).toBe('error');
    expect(result.errors.map((e: { reason: string }) => e.reason)).toContain('invalid_output');
  });
}, 120_000);

test("a reviewer's three nits are accepted", async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    seedNits(repo, 3);
    const { code, dir } = await review(repo);
    expect(code).toBe(0);
    const entry = readJournal(dir).entries.find((e) => e.key === 'review-conventions#1');
    expect(entry?.outcome).toBe('done');
  });
}, 120_000);

test('review-bugs is asked the security checks, and its coverage of them reaches the judge', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const { code, stderr, dir } = await review(repo);
    expect({ code, stderr: code === 0 ? '' : stderr }).toEqual({ code: 0, stderr: '' });
    const folder = readdirSync(dir).find((name) => name.replace(/^\d+-/, '') === 'review-bugs');
    const prompt = readFileSync(join(dir, folder ?? '', 'call-1', 'prompt.md'), 'utf8');
    for (const item of [
      '- Untrusted input stays marked and is never built into a command, path, regex, URL or prompt unwrapped.',
      '- No argument injection, path escape or shell.',
      '- Every permission the least its step needs.',
      '- No secret leaves its own host and header.',
      '- New hosts and dependencies vetted.',
    ]) {
      expect(prompt).toContain(item);
    }
    expect(prompt).toContain('6. Find where untrusted input enters the change');
    expect(prompt).toContain('per spawn, path, request or permission it adds or changes');
    expect(prompt).toContain('checklist item above, the security ones included');
    const evidence: { reviews: { lens: string; coverage: { what: string }[] }[] } = callInput(dir, 'judge', 'evidence');
    const bugs = evidence.reviews.find((each) => each.lens === 'bugs');
    expect(bugs?.coverage.map((each) => each.what)).toEqual([
      'footer(calls)',
      'Untrusted input',
      'Permissions and secrets',
    ]);
  });
}, 120_000);

test('a review runs five reviewers, and none is review-security', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const { code, stderr, keys, dir } = await review(repo);
    expect({ code, stderr: code === 0 ? '' : stderr }).toEqual({ code: 0, stderr: '' });
    const reviewers = ['requirements', 'architecture', 'bugs', 'tests', 'conventions'];
    const started = readEvents(dir)
      .filter((event) => event.type === 'stage:start')
      .map((event) => (event as unknown as { stage: string }).stage)
      .filter((stage) => stage.startsWith('review-'));
    expect(started.sort()).toEqual(reviewers.map((lens) => `review-${lens}`).sort());
    expect(keys).not.toContain('review-security#1');
    const { stages } = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    expect(Object.keys(stages)).not.toContain('review-security');
    const answers = JSON.parse(readFileSync(join(repo.dir, '.sail', 'fake', 'harness.json'), 'utf8'));
    expect(Object.keys(answers)).not.toContain('review-security');
    const evidence: { reviews: { lens: string; summary: string }[] } = callInput(dir, 'judge', 'evidence');
    expect(evidence.reviews.map(({ lens, summary }) => ({ lens, summary }))).toEqual(
      reviewers.map((lens) => ({ lens, summary: answers[`review-${lens}`][0].output.summary })),
    );
  });
}, 120_000);

test('each reviewer runs on its model: architecture and bugs on the frontier model, requirements and tests on Sonnet, conventions on Haiku', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const { code, stderr, dir } = await review(repo);
    expect({ code, stderr: code === 0 ? '' : stderr }).toEqual({ code: 0, stderr: '' });
    const models: Record<string, string | undefined> = {};
    for (const event of readEvents(dir)) {
      if (event.type !== 'stage:start') continue;
      const { stage, model } = event as unknown as { stage: string; model?: string };
      if (stage.startsWith('review-')) models[stage] = model;
    }
    expect(models).toEqual({
      'review-requirements': 'claude-sonnet-5-5',
      // frontier is on Opus until Fable's weekly limit resets on 2026-12-22.
      'review-architecture': 'claude-opus-5-5',
      'review-bugs': 'claude-opus-5-5',
      'review-tests': 'claude-sonnet-5-5',
      'review-conventions': 'claude-haiku-5-5',
    });
  });
}, 120_000);

test("the stages that write name CONTEXT.md as their own conventions, and a read-only reviewer names none, in the run's roster", async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const { dir } = await review(repo);
    const { stages } = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    const glossary = ['AGENTS.md', 'CONTEXT.md'];
    expect(stages['review-conventions'].conventions).toEqual(glossary);
    expect(stages.fix.conventions).toEqual(glossary);
    expect(stages['resolve-conflicts'].conventions).toEqual(glossary);
    expect(stages['review-bugs'].conventions).toBeUndefined();
    expect(stages['review-bugs'].budget.maxUsd).toBe(6);
    expect(stages['review-architecture'].budget.maxUsd).toBe(6);
    expect(stages['review-tests'].budget.maxUsd).toBe(3);
  });
}, 120_000);

test("only the stages that write get CONTEXT.md, and a read-only reviewer's prompt with the real AGENTS.md is under 20 KB", async () => {
  await withTempRepo(async (repo) => {
    const agents = readFileSync(join(OWN_SAIL, '..', 'AGENTS.md'), 'utf8');
    setUp(repo, seed(), undefined, {}, { 'AGENTS.md': agents });
    const { keys, dir } = await review(repo);
    const readOnly = [
      'review-requirements#1',
      'review-architecture#1',
      'review-bugs#1',
      'review-tests#1',
      'demonstrate#1',
      'check-fix#1',
    ];
    expect(readOnly.filter((key) => !keys.includes(key))).toEqual([]);
    expect(readOnly.map((key) => [key, conventionsOf(dir, key)])).toEqual(readOnly.map((key) => [key, ['AGENTS.md']]));
    // The judge reads the product's rules too (`.sail/product-vision.md`), never CONTEXT.md.
    expect(conventionsOf(dir, 'judge#1')).toEqual(['AGENTS.md', '.sail/product-vision.md']);
    expect(conventionsOf(dir, 'review-conventions#1')).toEqual(['AGENTS.md', 'CONTEXT.md']);
    expect(keys).toContain('fix#1');
    expect(conventionsOf(dir, 'fix#1')).toEqual(['AGENTS.md', 'CONTEXT.md']);
    const folder = readdirSync(dir).find((name) => name.endsWith('-review-bugs')) ?? 'missing';
    const prompt = readFileSync(join(dir, folder, 'call-1', 'prompt.md'), 'utf8');
    expect(prompt).toContain('# AGENTS.md');
    expect(Buffer.byteLength(prompt)).toBeLessThan(20_000);
  });
}, 120_000);

test("a reviewer's nits are listed in the report and reach neither the judge nor fix", async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const { code, stderr, dir } = await review(repo);
    expect({ code, stderr: code === 0 ? '' : stderr }).toEqual({ code: 0, stderr: '' });
    const line =
      '- conventions: `tot` is a terse name (src/cli/commands/show.ts): `tot` reads as a typo; `total` matches the rest of the file.';
    expect(callInput(dir, 'report', 'record').nits).toEqual([
      {
        lens: 'conventions',
        file: 'src/cli/commands/show.ts',
        title: '`tot` is a terse name',
        detail: '`tot` reads as a typo; `total` matches the rest of the file.',
      },
    ]);
    const folder = readdirSync(dir).find((name) => name.endsWith('-report'));
    const full = readFileSync(join(dir, folder ?? '', 'call-1', 'out', 'REVIEW.md'), 'utf8');
    const comment = (await pullRequest(repo)).comments.find((body) => body.includes('## sail review')) ?? '';
    for (const text of [full, comment]) {
      expect(text).toContain('### Nits');
      expect(text).toContain(line);
    }
    const evidence = callInput(dir, 'judge', 'evidence');
    for (const entry of evidence.reviews) expect(entry).not.toHaveProperty('nits');
    expect(JSON.stringify(evidence)).not.toContain('terse name');
    expect(JSON.stringify(callInput(dir, 'judge', 'findings'))).not.toContain('terse name');
    expect(JSON.stringify(callInput(dir, 'fix', 'findings'))).not.toContain('terse name');
  });
}, 120_000);

test("a reviewer's nits and low findings are cut to three", async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const sail = join(repo.dir, '.sail');
    const [answer] = JSON.parse(readFileSync(join(sail, 'fake', 'harness.json'), 'utf8'))['review-conventions'];
    answer.output.nits = ['a', 'b'].map((title) => ({ file: 'notes.txt', title, detail: 'y' }));
    answer.output.findings = ['c', 'd'].map((title) => ({ severity: 'low', file: 'notes.txt', title, detail: 'y' }));
    seedHarness(sail, 'review-conventions', [answer]);
    const { code, dir } = await review(repo);
    expect(code).toBe(0);
    const nits = callInput(dir, 'report', 'record').nits;
    expect(nits.map((each: { lens: string; title: string }) => [each.lens, each.title])).toEqual([
      ['conventions', 'a'],
      ['conventions', 'b'],
      ['conventions', 'c'],
    ]);
  });
}, 120_000);

test("reviewWorkflow() with no arguments runs no leak check: the leak check is the repository's own, and sail passes its own", async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    writeFileSync(
      join(repo.dir, '.sail', 'workflows', 'review', 'workflow.ts'),
      "import { reviewWorkflow } from 'sail-workflows/workflows/review/builder';\n\nexport default reviewWorkflow();\n",
    );
    repo.git('commit', '-qam', 'review with no leak check');
    const { code, stderr, dir } = await review(repo);
    expect({ code, stderr: code === 0 ? '' : stderr }).toEqual({ code: 0, stderr: '' });
    const keys = readJournal(dir).entries.map((entry) => entry.key);
    expect(keys.filter((key) => key.startsWith('leak-check#'))).toEqual([]);
    expect(keys).toContain('review-conventions#1');
    expect(
      callInput(dir, 'judge', 'findings').findings.filter((each: { id: string }) => each.id.startsWith('L')),
    ).toEqual([]);
  });
}, 120_000);
