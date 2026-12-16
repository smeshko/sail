// sail's own `chore` workflow, end to end through the CLI on the fakes: `sail FAKE-2 --workflow chore` in a temporary
// repository that holds a copy of the repository's own `.sail/`, its ports all fake (.sail/fake/*.json). FAKE-2 is
// patched to carry the `chore` label, which designates it for the workflow.
import { expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_FAILED, EXIT_OK, EXIT_REFUSED } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { patchTicket, seedHarness } from './helpers/fixture';
import { fakeTicket, onlyRun } from './helpers/groom-fixture';
import { writeOwnSail } from './helpers/own-sail';
import { runCaptured } from './helpers/run-captured';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

/** A repository with FAKE-2 labelled `chore`, and the scripted answers `seed` replaces. */
function choreRepo(repo: TempRepo, seed?: (sail: string) => void): void {
  const sail = writeOwnSail(repo);
  patchTicket(sail, 'FAKE-2', { labels: ['chore'] });
  seed?.(sail);
  repo.git('add', '.sail');
  repo.git('commit', '-q', '-m', 'seed');
}

async function chore(repo: TempRepo, source = 'FAKE-2') {
  const { code, stderr } = await runCaptured([source, '--workflow', 'chore'], repo.dir, { env: repo.env });
  return { code, stderr };
}

const keysOf = (dir: string) => readJournal(dir).entries.map((entry) => entry.key);
const lastComment = (repoDir: string) => fakeTicket(repoDir, 'FAKE-2').comments.at(-1)?.body ?? '';

test('a chore run writes, checks prose, validates twice as the seed drives it, and opens a pull request with no plan', async () => {
  await withTempRepo(async (repo) => {
    choreRepo(repo);
    expect(await chore(repo)).toEqual({ code: EXIT_OK, stderr: '' });
    const dir = onlyRun(repo.dir);
    expect(keysOf(dir)).toEqual([
      'intake#1',
      'write#1',
      'prose-only#1',
      'validate#1',
      'write#2',
      'prose-only#2',
      'validate#2',
      'open#1',
    ]);
    const folder = readdirSync(dir).find((name) => name.endsWith('-write')) as string;
    const feedback = JSON.parse(readFileSync(join(dir, folder, 'call-2', 'in', 'feedback.json'), 'utf8'));
    expect(feedback).toMatchObject({ ok: false, verify: { ok: false } });

    const { pullRequests } = JSON.parse(readFileSync(join(repo.dir, '.sail-runs', 'fake', 'prs.json'), 'utf8')) as {
      pullRequests: { body: string; title: string; labels: string[] }[];
    };
    const opened = pullRequests.filter((pr) => pr.body.includes('Surface: none'));
    expect(opened).toHaveLength(1);
    expect(opened[0]?.title).toBe('docs(sail): say how the cost total is read (FAKE-2)');
    // The light review takes the chore's pull request, and the full review does not.
    expect(opened[0]?.labels).toEqual(['review-light']);
    expect(fakeTicket(repo.dir, 'FAKE-2').state.type).toBe('started');
  });
}, 120_000);

test('a branch that changed more than prose hands the ticket over: chore off, needs-human on, unstarted, not a chore', async () => {
  await withTempRepo(async (repo) => {
    choreRepo(repo, (sail) =>
      writeFileSync(
        join(sail, 'fake', 'scripts', 'prose-only.json'),
        JSON.stringify([
          { exit: 1, output: { ok: false, paths: ['src/cli/index.ts'], outside: ['src/cli/index.ts'] } },
        ]),
      ),
    );
    expect((await chore(repo)).code).toBe(EXIT_FAILED);
    expect(keysOf(onlyRun(repo.dir))).toEqual(['intake#1', 'write#1', 'prose-only#1', 'hand-over-ticket#1']);
    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    expect(ticket.labels).toContain('needs-human');
    expect(ticket.labels).not.toContain('chore');
    expect(ticket.state.type).toBe('unstarted');
    expect(lastComment(repo.dir)).toContain('not a chore');
    expect(lastComment(repo.dir)).toContain('src/cli/index.ts');
  });
}, 120_000);

test('a write that ends blocked hands the ticket over, saying write blocked', async () => {
  await withTempRepo(async (repo) => {
    choreRepo(repo, (sail) =>
      seedHarness(sail, 'write', [
        { outcome: 'blocked', reason: 'the ticket needs a code change', messages: [], turns: 1 },
      ]),
    );
    expect((await chore(repo)).code).toBe(EXIT_FAILED);
    expect(keysOf(onlyRun(repo.dir))).toEqual(['intake#1', 'write#1', 'hand-over-ticket#1']);
    expect(lastComment(repo.dir)).toContain('write blocked: the ticket needs a code change');
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toContain('needs-human');
  });
}, 120_000);

test('a ticket without the chore label is refused with exit code 3 and no run directory', async () => {
  await withTempRepo(async (repo) => {
    choreRepo(repo);
    expect((await chore(repo, 'FAKE-1')).code).toBe(EXIT_REFUSED);
    const runs = join(repo.dir, '.sail-runs');
    const made = existsSync(runs)
      ? readdirSync(runs).filter((n) => n !== 'fake' && n !== 'queue' && n !== 'watcher')
      : [];
    expect(made).toEqual([]);
  });
}, 120_000);

test("a chore run's roster names write, prose-only, validate, open and hand-over-ticket, and no plan", async () => {
  await withTempRepo(async (repo) => {
    choreRepo(repo);
    await chore(repo);
    const header = JSON.parse(readFileSync(join(onlyRun(repo.dir), 'run.json'), 'utf8')) as {
      stages: Record<string, unknown>;
    };
    const names = Object.keys(header.stages);
    for (const name of ['write', 'prose-only', 'validate', 'open', 'hand-over-ticket']) expect(names).toContain(name);
    expect(names).not.toContain('plan');
    expect(names).not.toContain('load-plan');
  });
}, 120_000);
