// sail's own `review` workflow, end to end on the fakes: the criteria its judge answers by id. The other parts are the `test/sail-review-*-run.test.ts` files, which share `test/helpers/own-review.ts`.
// A pull request that adds `schemas/sail.demo.v1.json` picks the `on-disk-clean-break` criterion; the judge's seeded answer decides its verdict, and a pick the judge leaves unanswered fails the run.
import { expect, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readEvents } from '../src/events/consumers/ndjson';
import { seedHarness } from './helpers/fixture';
import { callInput, oneRound, review, setUp } from './helpers/own-review';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

const ID = 'on-disk-clean-break';

/** A pull request that adds a schema, whose judge answers `criteria` for the picked criterion (none when left out). */
function schemaChange(repo: TempRepo, criteria?: { id: string; verdict: string; evidence: string }[]): void {
  mkdirSync(join(repo.dir, 'schemas'));
  setUp(repo, undefined, undefined, { 'schemas/sail.demo.v1.json': '{}\n' });
  const sail = join(repo.dir, '.sail');
  const [answer] = JSON.parse(readFileSync(join(sail, 'fake', 'harness.json'), 'utf8')).judge;
  if (criteria !== undefined) answer.output.criteria = criteria;
  seedHarness(sail, 'judge', [answer]);
  oneRound(repo, ['K1']);
}

test('a review of a change that matches no criteria file runs criteria before validation, and the judge after jev-triage', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    oneRound(repo);
    const { code, keys, dir } = await review(repo);
    expect(code).toBe(0);
    expect(keys.indexOf('criteria#1')).toBeLessThan(keys.indexOf('validate#1'));
    const at = keys.indexOf('jev-triage#1');
    expect(keys.slice(at, at + 2)).toEqual(['jev-triage#1', 'judge#1']);
    expect(callInput(dir, 'judge', 'criteria')).toEqual({ changed: 1, files: [], criteria: [] });
  });
}, 120_000);

test('a picked criterion reaches the judge, and a pass makes no K finding', async () => {
  await withTempRepo(async (repo) => {
    schemaChange(repo, [{ id: ID, verdict: 'pass', evidence: 'the schema is new' }]);
    const { code, stderr, dir } = await review(repo);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    const picked = callInput(dir, 'judge', 'criteria');
    expect(picked.files).toEqual(['.sail/expertise/on-disk-state.md']);
    expect(picked.criteria.map((each: { id: string }) => each.id)).toEqual([ID]);
    expect(JSON.stringify(callInput(dir, 'fix', 'findings'))).not.toContain('"K1"');
    const folder = readdirSync(dir).find((entry) => entry.endsWith('-report')) ?? '';
    const report = readFileSync(join(dir, folder, 'call-1', 'out', 'REVIEW.md'), 'utf8');
    expect(report).toContain('### Criteria');
    expect(report).toContain(`| ${ID} | .sail/expertise/on-disk-state.md | pass | the schema is new |`);
  });
}, 120_000);

// The finding names no file: the criteria file is the rule, not where the problem is, and the fix agent may write it.
test('a failed criterion is finding K1 from criteria, decided fix and sent to the fix pass, naming no file', async () => {
  await withTempRepo(async (repo) => {
    schemaChange(repo, [{ id: ID, verdict: 'fail', evidence: 'the version stays 1' }]);
    const { code, stderr, dir } = await review(repo);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    const { findings } = callInput(dir, 'fix', 'findings');
    const k = findings.find((each: { id: string }) => each.id === 'K1');
    expect(k).toMatchObject({
      id: 'K1',
      source: 'criteria',
      severity: 'high',
      file: '',
      detail: 'the version stays 1',
    });
    expect(k.title).toStartWith(`Criterion ${ID} fails`);
  });
}, 120_000);

test('a judge that leaves a picked criterion unanswered fails the run, naming the id', async () => {
  await withTempRepo(async (repo) => {
    schemaChange(repo);
    const { code, dir } = await review(repo);
    expect(code).toBe(1);
    const ended = readEvents(dir).find((event) => event.type === 'run:end');
    expect(JSON.stringify(ended)).toContain(`judge left criterion ${ID} without a verdict`);
    expect(JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'))).not.toHaveProperty('handOver');
  });
}, 120_000);

test('a criteria file that repeats an id ends the run at criteria#1, before validation and any reviewer has run', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const shipped = readFileSync(join(repo.dir, '.sail', 'expertise', 'on-disk-state.md'), 'utf8');
    writeFileSync(join(repo.dir, '.sail', 'expertise', 'repeat.md'), shipped);
    const { code, keys, dir } = await review(repo);
    expect(code).toBe(1);
    expect(readdirSync(dir).some((entry) => entry.endsWith('-criteria'))).toBe(true);
    expect(keys).toEqual(['intake#1', 'requirements#1', 'commits#1', 'criteria#1']);
  });
}, 120_000);

test('the run header records review at version 25', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    oneRound(repo);
    const { dir } = await review(repo);
    const header = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
    expect(header.workflow.version).toBe(25);
  });
}, 120_000);

test("the judge's prompt holds the product vision as a convention, and a reviewer's does not", async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    oneRound(repo);
    const { dir } = await review(repo);
    const prompt = (stage: string) => {
      const folder = readdirSync(dir).find((entry) => entry.endsWith(`-${stage}`)) ?? '';
      return readFileSync(join(dir, folder, 'call-1', 'prompt.md'), 'utf8');
    };
    const heading = '## Repository conventions: .sail/product-vision.md';
    const vision = readFileSync(join(repo.dir, '.sail', 'product-vision.md'), 'utf8').trim();
    expect(prompt('judge')).toContain(`${heading}\n\n${vision}`);
    expect(prompt('review-bugs')).not.toContain(heading);
  });
}, 120_000);
