// An alias's price in a run (ADW-600): a call on the first model of an alias with a `price` costs its tokens at that
// price in its events, its result, `summary.json` and both budgets, while an unpriced call and a try on a backup keep the
// harness's figure. The fixture's spec call spends 5200 + 18400 + 3100 + 1450 = 28150 tokens, scripted at $0.3125.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HarnessScript } from '../../src/adapters/fake/harness';
import { type RunEnd, runWorkflow } from '../../src/engine/runtime';
import { formatIssue, validateRunDir } from '../../src/engine/schemas';
import { readEvents } from '../../src/events/consumers/ndjson';
import type { SailEvent } from '../../src/events/types';
import { fakeAdapters } from '../helpers/adapters';
import { writeHarnessScript } from '../helpers/agent-fixture';
import { copyFixture, edit } from '../helpers/fixture';
import { withTempRepo } from '../helpers/temp-repo';

let machine = '';
const saved = process.env.SAIL_HOME;
beforeEach(() => {
  machine = mkdtempSync(join(tmpdir(), 'sail-price-'));
  process.env.SAIL_HOME = machine;
});
afterEach(() => {
  if (saved === undefined) delete process.env.SAIL_HOME;
  else process.env.SAIL_HOME = saved;
  rmSync(machine, { recursive: true, force: true });
});

const priced = (rate: number) =>
  `{ model: claude-opus-5-5, price: { input: ${rate}, output: ${rate}, cacheRead: ${rate}, cacheWrite: ${rate} } }`;

/** The fixture's `.sail/` in `repoDir`, its `deep` alias replaced by `deep`. */
function withDeep(repoDir: string, deep: string): string {
  const sail = copyFixture(repoDir);
  edit(sail, 'project.yaml', 'deep: claude-opus-5-5', `deep: ${deep}`);
  return sail;
}

async function ran(cwd: string): Promise<RunEnd> {
  const end = await runWorkflow({
    cwd,
    adapters: await fakeAdapters(cwd),
    workflow: 'ticket-to-pr',
    ticket: 'FAKE-1',
  });
  if ('refused' in end) throw new Error(`refused: ${end.refused}`);
  return end;
}

const ends = (dir: string, key: string) =>
  readEvents(dir).filter(
    (event): event is Extract<SailEvent, { type: 'harness:session_end' }> =>
      event.type === 'harness:session_end' && event.key === key,
  );
const resultOf = (dir: string, key: string) => {
  const stageEnd = readEvents(dir).find((event) => event.type === 'stage:end' && event.key === key);
  if (stageEnd?.type !== 'stage:end') throw new Error(`no stage:end for ${key}`);
  return JSON.parse(readFileSync(join(dir, stageEnd.resultPath), 'utf8')) as {
    outcome: string;
    usage: { costUsd: number };
    errors?: { reason: string; message: string }[];
  };
};
const summaryOf = (dir: string) => JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8'));

test('a call on a priced alias records its tokens at the price in its events, result and summary, and the run totals sum priced and unpriced calls', async () => {
  await withTempRepo(async (repo) => {
    withDeep(repo.dir, priced(1));
    const end = await ran(repo.dir);
    expect(end.status).toBe('completed');
    expect(validateRunDir(end.dir).issues.map(formatIssue)).toEqual([]);
    expect(ends(end.dir, 'spec#1').map((e) => e.usage.costUsd)).toEqual([0.02815]);
    expect(resultOf(end.dir, 'spec#1').usage.costUsd).toBe(0.02815);
    const summary = summaryOf(end.dir);
    expect(summary.calls.find((call: { key: string }) => call.key === 'spec#1').costUsd).toBe(0.02815);
    const unpriced = ends(end.dir, 'implement#1').map((e) => e.usage.costUsd);
    expect(unpriced.every((cost) => cost > 0.02815 || cost === 0)).toBe(true);
    const all = readEvents(end.dir).flatMap((e) => (e.type === 'harness:session_end' ? [e.usage.costUsd] : []));
    expect(summary.totals.usage.costUsd).toBeCloseTo(
      all.reduce((a, b) => a + b, 0),
      6,
    );
    const header = JSON.parse(readFileSync(join(end.dir, 'run.json'), 'utf8'));
    expect(header.stages.spec.price).toEqual({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1 });
    expect(header.stages.implement).not.toHaveProperty('price');
  });
}, 90_000);

test('a call on an alias with no price keeps the cost its harness scripted', async () => {
  await withTempRepo(async (repo) => {
    withDeep(repo.dir, '{ model: claude-opus-5-5 }');
    const end = await ran(repo.dir);
    expect(ends(end.dir, 'spec#1').map((e) => e.usage.costUsd)).toEqual([0.3125]);
    expect(resultOf(end.dir, 'spec#1').usage.costUsd).toBe(0.3125);
  });
}, 90_000);

test("a priced call whose tokens at the price reach its step's maxUsd ends error with budget_exceeded", async () => {
  await withTempRepo(async (repo) => {
    withDeep(repo.dir, priced(100));
    const end = await ran(repo.dir);
    expect(end.status).toBe('failed');
    const result = resultOf(end.dir, 'spec#1');
    expect(result.outcome).toBe('error');
    expect(result.errors).toEqual([{ reason: 'budget_exceeded', message: 'budget exceeded: maxUsd 2' }]);
    const exceeded = readEvents(end.dir).filter((e) => e.type === 'budget:exceeded' && e.key === 'spec#1');
    expect(exceeded.map((e) => (e.type === 'budget:exceeded' ? [e.budget, e.limit] : null))).toEqual([['usd', 2]]);
  });
}, 90_000);

test('a run whose priced spend reaches its run budget is suspended budget_exceeded', async () => {
  await withTempRepo(async (repo) => {
    const sail = withDeep(repo.dir, priced(1));
    edit(
      sail,
      'project.yaml',
      'budgets: { run: { maxUsd: 25, maxMinutes: 90 } }',
      'budgets: { run: { maxUsd: 0.01, maxMinutes: 90 } }',
    );
    const end = await ran(repo.dir);
    expect([end.status, end.stopReason]).toEqual(['suspended', 'budget_exceeded']);
    const spent = readEvents(end.dir).flatMap((e) => (e.type === 'harness:session_end' ? [e.usage.costUsd] : []));
    expect(spent.at(-1)).toBeGreaterThanOrEqual(0.01);
    expect(spent.at(-1)).toBeLessThan(0.02815);
  });
}, 90_000);

test('a try on a backup of a priced alias keeps the harness figure', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    edit(
      sail,
      'project.yaml',
      '  workspace: { use: fake }\n',
      '  workspace: { use: fake }\n  harnesses: { second: { use: fake, account: second, script: ./fake/second.json } }\n',
    );
    edit(
      sail,
      'project.yaml',
      'deep: claude-opus-5-5',
      `deep: { model: claude-opus-5-5, price: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }, backups: [{ harness: second, model: backup-model }] }`,
    );
    const script = JSON.parse(readFileSync(join(sail, 'fake', 'harness.json'), 'utf8')) as HarnessScript;
    writeFileSync(join(sail, 'fake', 'second.json'), JSON.stringify(script));
    script['spec#1'] = [
      { outcome: 'error', reason: 'usage_limit', message: 'limit', resetsAt: '2099-01-01T00:00:00.000Z' },
      ...(script.spec ?? []),
    ];
    writeHarnessScript(repo.dir, script);
    const end = await ran(repo.dir);
    expect(end.status).toBe('completed');
    const costs = ends(end.dir, 'spec#1').map((e) => e.usage.costUsd);
    expect(costs.at(-1)).toBe(0.3125);
  });
}, 90_000);
