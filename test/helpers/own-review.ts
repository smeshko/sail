// The shared setup of the `test/sail-review-*-run.test.ts` files: sail's own `review` workflow run end to end through the CLI
// on the fakes, in a temporary repository that holds a copy of the repository's own `.sail/`.
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { readJournal } from '../../src/engine/journal';
import { readEvents } from '../../src/events/consumers/ndjson';
import { seedHarness } from './fixture';
import { nouls, onlyRun, writeOwnSail } from './own-sail';
import { runCaptured } from './run-captured';
import type { TempRepo } from './temp-repo';

export const RUN = ['#7', '--workflow', 'review'];

export const TARGETS = ['V1', 'D1', 'R2'];

/** Jev's seed: every targeted finding at `0.99` but those `overrides` names. */
export const seed = (overrides: Record<string, number> = {}) =>
  nouls({
    'leak-1': overrides['leak-1'] ?? 0,
    'leak-2': 0,
    ...Object.fromEntries(TARGETS.map((id) => [id, overrides[id] ?? 0.99])),
  });

/** The repository's own `.sail/` on fakes, with fake pull request #7 pointed at commits the repository holds. */
export function setUp(
  repo: TempRepo,
  jev?: object,
  gateFile?: string,
  extra: Record<string, string> = {},
  conventions?: Record<string, string>,
): void {
  writeOwnSail(repo, { ...(jev === undefined ? {} : { jev }), ...(conventions === undefined ? {} : { conventions }) });
  const base = repo.git('rev-parse', 'HEAD').trim();
  writeFileSync(join(repo.dir, 'notes.txt'), 'a change\n');
  repo.git('add', 'notes.txt');
  for (const [name, text] of Object.entries(extra)) {
    writeFileSync(join(repo.dir, name), text);
    repo.git('add', name);
  }
  if (gateFile !== undefined) {
    // A file of the workflow package is not in the repository, whose config names a copy outside it: the pull request
    // adds it, which is a gate change as much as an edit is.
    mkdirSync(dirname(join(repo.dir, gateFile)), { recursive: true });
    if (gateFile.startsWith('.sail/')) appendFileSync(join(repo.dir, gateFile), '\n// a gate change\n');
    else writeFileSync(join(repo.dir, gateFile), '# a gate change\n');
    repo.git('add', gateFile);
  }
  repo.git('commit', '-m', 'the pull request');
  const head = repo.git('rev-parse', 'HEAD').trim();
  const prs = join(repo.dir, '.sail', 'fake', 'prs.json');
  writeFileSync(
    prs,
    readFileSync(prs, 'utf8')
      .replaceAll('cb9c6b50425ad5072892f561cc7459be4c65983d', head)
      .replaceAll('8cdaad7c30e274ed1e7ae6dfd185d6bd14087447', base),
  );
}

/** Changes fake pull request #7's seed: its checks, merges, base sha, whatever `change` sets. */
export function editPullRequest(repo: TempRepo, change: Record<string, unknown>): void {
  const prs = join(repo.dir, '.sail', 'fake', 'prs.json');
  const world = JSON.parse(readFileSync(prs, 'utf8'));
  Object.assign(world.pullRequests[0], change);
  writeFileSync(prs, JSON.stringify(world));
}

/**
 * Commits `text` to `file` on a branch off the pull request's base, back on the pull request after, and makes that
 * commit #7's base sha: the base moved while the review ran.
 */
export function moveBase(repo: TempRepo, file: string, text: string): string {
  const prs = JSON.parse(readFileSync(join(repo.dir, '.sail', 'fake', 'prs.json'), 'utf8'));
  repo.git('checkout', '-q', '-b', 'moved', prs.pullRequests[0].baseSha);
  writeFileSync(join(repo.dir, file), text);
  repo.git('add', file);
  repo.git('commit', '-q', '-m', 'the base moves');
  const moved = repo.git('rev-parse', 'HEAD').trim();
  repo.git('checkout', '-q', '-');
  editPullRequest(repo, { baseSha: moved });
  return moved;
}

/** `sail port codehost get-pull-request 7` in `repo`: its head, labels and comment bodies. */
export async function pullRequest(
  repo: TempRepo,
): Promise<{ headSha: string; labels: string[]; comments: string[]; body: string }> {
  const { stdout } = await runCaptured(['port', 'codehost', 'get-pull-request', '7'], repo.dir, { env: repo.env });
  const pr = JSON.parse(stdout.trim().split('\n').at(-1) ?? 'null');
  return {
    headSha: pr.headSha,
    body: pr.body,
    labels: pr.labels,
    comments: pr.comments.map((each: { body: string }) => each.body),
  };
}

/** The keys from merge#1 on: the landing. */
export const landing = (keys: string[]) => keys.slice(keys.indexOf('merge#1'));

/** Seeds `check-fix#1` with the fake's every-target-resolved answers, and `extra` targets resolved too, so the fix loop ends after one round. */
export function oneRound(repo: TempRepo, extra: string[] = []): void {
  const sail = join(repo.dir, '.sail');
  const seeds = JSON.parse(readFileSync(join(sail, 'fake', 'harness.json'), 'utf8'));
  const [answer] = seeds['check-fix'];
  for (const finding of extra) answer.output.items.push({ finding, resolved: true, detail: 'Holds.' });
  seedHarness(sail, 'check-fix#1', [answer]);
}

/** `sail '#7' --workflow review` (or `workflow`) in `repo`: its exit code and stderr, the keys its journal holds and its run directory. */
export async function review(
  repo: TempRepo,
  workflow = 'review',
): Promise<{ code: number; stderr: string; keys: string[]; dir: string }> {
  const { code, stderr } = await runCaptured(['#7', '--workflow', workflow], repo.dir, { env: repo.env });
  let dir: string;
  try {
    dir = onlyRun(repo.dir);
  } catch (error) {
    throw new Error(`${error}\nexit ${code}\n${stderr}`);
  }
  return { code, stderr, keys: readJournal(dir).entries.map((entry) => entry.key), dir };
}

export const asked = (dir: string, key: string) =>
  readEvents(dir).filter((event) => event.type === 'jev:asked' && (event as { key?: string }).key === key);

export function callInput(dir: string, stage: string, name: string) {
  const folder = readdirSync(dir).find((entry) => entry.endsWith(`-${stage}`));
  return JSON.parse(readFileSync(join(dir, folder ?? '', 'call-1', 'in', `${name}.json`), 'utf8'));
}

/** Seeds the validate stage's reports by call: each a failing test's name, or null for a validation that passes. */
export function seedValidate(repo: TempRepo, failing: (string | null)[]): void {
  const reports = failing.map((name) =>
    name === null
      ? {
          exit: 0,
          output: { ok: true, uncommitted: [], verify: { ok: true, exitCode: 0, tail: ' 1990 pass\n 0 fail' } },
        }
      : {
          exit: 1,
          output: {
            ok: false,
            uncommitted: [],
            verify: { ok: false, exitCode: 1, tail: `1 failing test:\n\n(fail) ${name}\n\n 1989 pass\n 1 fail` },
          },
        },
  );
  writeFileSync(join(repo.dir, '.sail', 'fake', 'scripts', 'validate.json'), JSON.stringify(reports));
}

/** Seeds the judge's answer with only the decisions `verdicts` names, each at its verdict and with no ticket. */
export function judgeSeed(repo: TempRepo, verdicts: Record<string, 'fix' | 'drop'>): void {
  const sail = join(repo.dir, '.sail');
  const [answer] = JSON.parse(readFileSync(join(sail, 'fake', 'harness.json'), 'utf8')).judge;
  answer.output.decisions = answer.output.decisions
    .filter((each: { finding: string }) => each.finding in verdicts)
    .map((each: { finding: string }) => ({ ...each, verdict: verdicts[each.finding], ticket: null }));
  if (verdicts.D1 !== 'fix') delete answer.output.raised;
  seedHarness(sail, 'judge', [answer]);
}

/** The conventions the `prompt:rendered` event of `key` lists. */
export function conventionsOf(dir: string, key: string): unknown {
  const event = readEvents(dir).find((candidate) => candidate.type === 'prompt:rendered' && candidate.key === key);
  return (event as { conventions?: string[] } | undefined)?.conventions;
}

/** Seeds the set-replay stage's reports by call: each a script's exit code and its output. */
export function seedReplay(repo: TempRepo, reports: { exit: number; output: object }[]): void {
  writeFileSync(join(repo.dir, '.sail', 'fake', 'scripts', 'set-replay.json'), JSON.stringify(reports));
}

/** The text of the `REVIEW.md` the report call wrote. */
export function reviewMarkdown(dir: string): string {
  const folder = readdirSync(dir).find((entry) => entry.endsWith('-report')) ?? '';
  return readFileSync(join(dir, folder, 'call-1', 'out', 'REVIEW.md'), 'utf8');
}

/** The output of the first call of `stage` in run `dir`, as its result.json holds it. */
export function callOutput(dir: string, stage: string) {
  const folder = readdirSync(dir).find((entry) => entry.endsWith(`-${stage}`));
  return JSON.parse(readFileSync(join(dir, folder ?? '', 'call-1', 'result.json'), 'utf8')).output;
}
