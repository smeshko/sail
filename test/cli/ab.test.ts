// `sail ab`, in process through run(): the fixture repository's source run (`sail FAKE-1`, run once per file) copied into
// a repository of its own, whose fake ports answer every trial.
import { afterAll, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_FAILED, EXIT_OK, EXIT_REFUSED } from '../../src/cli/exit-codes';
import type { Comparison } from '../../src/engine/comparison';
import { readRunHeader } from '../../src/engine/run-header';
import { validateDocument } from '../../src/engine/schemas';
import { runCaptured } from '../helpers/run-captured';
import { sharedSource } from '../helpers/seeded';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const source = sharedSource();
afterAll(() => source.release());

interface World {
  repo: TempRepo;
  runId: string;
  runDir: string;
  ab(args: string[], options?: Parameters<typeof runCaptured>[2]): ReturnType<typeof runCaptured>;
  comparisons(): Comparison[];
}

async function inWorld<T>(body: (world: World) => Promise<T>): Promise<T> {
  return withTempRepo(async (repo) => {
    const from = await source.copyInto(repo.dir);
    // The source run's own commits are dated by the test's fixed git clock: none counts here.
    Bun.spawnSync(['git', '-C', repo.dir, 'update-ref', '-d', `refs/sail/runs/${from.runId}`], { env: repo.env });
    return body({
      repo,
      runId: from.runId,
      runDir: from.dir,
      ab: (args, options) => runCaptured(['ab', from.runId, ...args], repo.dir, { env: repo.env, ...options }),
      comparisons: () => {
        const root = join(from.dir, 'comparisons');
        if (!existsSync(root)) return [];
        return readdirSync(root).map((id) => JSON.parse(readFileSync(join(root, id, 'comparison.json'), 'utf8')));
      },
    });
  });
}

// The last such line: with --yes the estimate's `A ` and `B ` lines come before the report's rows.
const line = (stdout: string, start: string) =>
  stdout
    .split('\n')
    .filter((l) => l.startsWith(start))
    .at(-1) ?? '';
const worktrees = (repo: TempRepo) =>
  Bun.spawnSync(['git', '-C', repo.dir, 'worktree', 'list'], { env: repo.env }).stdout.toString();

test('a comparison of spec under model=default prints a row per side, agreement and the compared fields, and stores a valid record', async () => {
  await inWorld(async (world) => {
    const ran = await world.ab(['spec', '--variant', 'model=default', '-n', '2', '--yes']);
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.stderr).toBe('');
    const a = line(ran.stdout, 'A ');
    const b = line(ran.stdout, 'B ');
    expect(a).toContain('claude-opus-5-5');
    expect(b).toContain('model=default');
    expect(b).toContain('claude-sonnet-5');
    for (const row of [a, b]) {
      expect(row).toContain('done 2/2');
      expect(row).toContain('agree 2/2');
    }
    expect(line(ran.stdout, 'compared:')).toContain('tasks.length');
    const [stored] = world.comparisons();
    expect(validateDocument('sail.comparison.v1', stored)).toEqual([]);
    expect(stored?.status).toBe('completed');
    expect(stored?.results).toHaveLength(4);
    expect(worktrees(world.repo)).not.toContain('comparisons');
  });
}, 180_000);

test('without --yes and without a terminal it prints the estimate and refuses, starting nothing', async () => {
  await inWorld(async (world) => {
    const ran = await world.ab(['spec', '--variant', 'model=default', '-n', '2']);
    expect(ran.code).toBe(EXIT_REFUSED);
    expect(line(ran.stdout, 'A ')).toContain('2 ×');
    expect(line(ran.stdout, 'total')).not.toBe('');
    expect(ran.stderr).toContain('--yes');
    expect(existsSync(join(world.runDir, 'comparisons'))).toBe(false);
  });
}, 180_000);

test('a terminal answering no starts nothing and exits 0, and answering yes runs the trials', async () => {
  await inWorld(async (world) => {
    const asked: string[] = [];
    const no = await world.ab(['spec', '--variant', 'effort=low', '-n', '1'], {
      confirm: async (question) => {
        asked.push(question);
        return false;
      },
    });
    expect(no.code).toBe(EXIT_OK);
    expect(no.stdout).toContain('not started');
    expect(asked).toHaveLength(1);
    expect(existsSync(join(world.runDir, 'comparisons'))).toBe(false);
    const yes = await world.ab(['spec', '--variant', 'effort=low', '-n', '1'], { confirm: async () => true });
    expect(yes.code).toBe(EXIT_OK);
    expect(world.comparisons()[0]?.results).toHaveLength(2);
  });
}, 180_000);

test("a trial whose answer differs from the recorded one disagrees, and the report's agree column counts it", async () => {
  await inWorld(async (world) => {
    const path = join(world.repo.dir, '.sail', 'fake', 'harness.json');
    const script = JSON.parse(readFileSync(path, 'utf8'));
    script.spec[0].output.tasks.pop();
    writeFileSync(path, JSON.stringify(script));
    const ran = await world.ab(['spec', '--variant', 'effort=low', '-n', '2', '--yes']);
    expect(ran.code).toBe(EXIT_OK);
    expect(line(ran.stdout, 'A ')).toContain('agree 0/2');
    expect(line(ran.stdout, 'B ')).toContain('agree 0/2');
  });
}, 180_000);

test.each<[string, string[], string]>([
  ['a script stage', ['tests', '--variant', 'model=default', '--yes'], 'script stage'],
  ['a multi-step stage', ['publish', '--variant', 'model=default', '--yes'], 'multi-step'],
  ['an unknown model alias', ['spec', '--variant', 'model=nope', '--yes'], 'nope'],
  ['an effort outside the five levels', ['spec', '--variant', 'effort=huge', '--yes'], 'huge'],
  ['a removal of Bash', ['spec', '--variant', 'tools=-Bash', '--yes'], 'commands'],
  ['a missing prompt file', ['spec', '--variant', 'prompt=./missing.md', '--yes'], 'missing.md'],
  ['no trials', ['spec', '--variant', 'effort=low', '-n', '0', '--yes'], '-n'],
  ['more calls than the stage has', ['spec', '--variant', 'effort=low', '--last', '9', '--yes'], '1 calls'],
])(
  '%s is refused with exit 3 and writes nothing',
  async (_, args, reason) => {
    await inWorld(async (world) => {
      const ran = await world.ab(args);
      expect(ran.code).toBe(EXIT_REFUSED);
      expect(ran.stderr).toContain(reason);
      expect(existsSync(join(world.runDir, 'comparisons'))).toBe(false);
    });
  },
  180_000,
);

test('a call after a commit in the run is refused with the committed message', async () => {
  await inWorld(async (world) => {
    const base = readRunHeader(world.runDir).repository?.baseSha ?? '';
    const git = (...args: string[]) =>
      Bun.spawnSync(['git', '-C', world.repo.dir, ...args], {
        env: { ...world.repo.env, GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z', GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z' },
      })
        .stdout.toString()
        .trim();
    const sha = git('commit-tree', `${base}^{tree}`, '-p', base, '-m', 'work');
    git('update-ref', `refs/sail/runs/${world.runId}`, sha);
    const ran = await world.ab(['spec', '--variant', 'effort=low', '--yes']);
    expect(ran.code).toBe(EXIT_REFUSED);
    expect(ran.stderr).toContain('committed');
    expect(ran.stderr).toContain('base');
    expect(existsSync(join(world.runDir, 'comparisons'))).toBe(false);
  });
}, 180_000);

test('--last 2 on a stage called twice stores calls 1 and 2 and 2·n results a side', async () => {
  await inWorld(async (world) => {
    const ran = await world.ab(['implement', '--variant', 'effort=low', '--last', '2', '-n', '1', '--yes']);
    expect(ran.code).toBe(EXIT_OK);
    const [stored] = world.comparisons();
    expect(stored?.calls).toEqual([1, 2]);
    expect(stored?.results.filter((r) => r.side === 'a')).toHaveLength(2);
    expect(stored?.results.filter((r) => r.side === 'b')).toHaveLength(2);
  });
}, 180_000);

test('an interrupt stores the comparison as interrupted, leaves no worktree and exits 1', async () => {
  await inWorld(async (world) => {
    const ran = await world.ab(['spec', '--variant', 'effort=low', '-n', '2', '--yes'], {
      onInterrupt: (handler) => {
        queueMicrotask(handler);
        return () => {};
      },
    });
    expect(ran.code).toBe(EXIT_FAILED);
    expect(world.comparisons()[0]?.status).toBe('interrupted');
    expect(worktrees(world.repo)).not.toContain('comparisons');
  });
}, 180_000);

test('sail --help lists sail ab', async () => {
  const { stdout } = await runCaptured(['--help']);
  expect(stdout).toMatch(/^ {2}sail ab <run> <stage> --variant <key=value,…>/m);
});
