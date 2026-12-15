// `sail ab`, in process through run(): the fixture repository's source run (`sail FAKE-1`, run once per file) copied into
// a repository of its own, whose fake ports answer every trial.
import { afterAll, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test("each side records and prints the effort it runs at: A the roster's, B its variant alias's", async () => {
  await inWorld(async (world) => {
    const yaml = join(world.repo.dir, '.sail', 'project.yaml');
    writeFileSync(
      yaml,
      readFileSync(yaml, 'utf8').replace(
        'models: { default: claude-sonnet-5, deep: claude-opus-5-5 }',
        'models: { default: { model: claude-sonnet-5, effort: low }, deep: claude-opus-5-5 }',
      ),
    );
    const runJson = join(world.runDir, 'run.json');
    const header = JSON.parse(readFileSync(runJson, 'utf8'));
    header.stages.spec.effort = 'high';
    chmodSync(runJson, 0o644);
    writeFileSync(runJson, JSON.stringify(header));
    const ran = await world.ab(['spec', '--variant', 'model=default', '-n', '1', '--yes']);
    expect(ran.code).toBe(EXIT_OK);
    expect(ran.stdout).toContain('A  claude-opus-5-5 high');
    expect(world.comparisons()[0]?.sides).toMatchObject({ a: { effort: 'high' }, b: { effort: 'low' } });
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

test('sail ab ls prints a header row and one row per comparison, and show prints the report again', async () => {
  await inWorld(async (world) => {
    const ran = await world.ab(['spec', '--variant', 'model=default', '-n', '2', '--yes']);
    const listed = await runCaptured(['ab', 'ls'], world.repo.dir, { env: world.repo.env });
    expect(listed.code).toBe(EXIT_OK);
    const [head, row, ...rest] = listed.stdout.trimEnd().split('\n');
    expect(head).toContain('comparison');
    expect(rest).toEqual([]);
    for (const part of [world.runId, 'spec', 'model=default', 'completed', '2 × 1']) expect(row).toContain(part);
    const id = row?.split(' ')[0] ?? '';
    const shown = await runCaptured(['ab', 'show', id], world.repo.dir, { env: world.repo.env });
    expect(shown.code).toBe(EXIT_OK);
    for (const start of ['A ', 'B ', 'compared:']) expect(line(shown.stdout, start)).toBe(line(ran.stdout, start));
    const unknown = await runCaptured(['ab', 'show', 'ab-nope'], world.repo.dir, { env: world.repo.env });
    expect(unknown.code).toBe(EXIT_REFUSED);
    expect(unknown.stderr).toContain('ab-nope');
  });
}, 180_000);

test('sail ab ls says there are none, and works while project.yaml fails its schema', async () => {
  await inWorld(async (world) => {
    writeFileSync(join(world.repo.dir, '.sail', 'project.yaml'), 'not: [valid');
    expect(await runCaptured(['ab', 'ls'], world.repo.dir, { env: world.repo.env })).toEqual({
      code: EXIT_OK,
      stdout: 'no comparisons in .sail-runs\n',
      stderr: '',
    });
  });
}, 180_000);

test("a comparison.json that isn't JSON gets a ? row and a line on stderr, and the others are still listed", async () => {
  await inWorld(async (world) => {
    await world.ab(['spec', '--variant', 'effort=low', '-n', '1', '--yes']);
    const broken = join(world.runDir, 'comparisons', 'ab-broken');
    mkdirSync(broken, { recursive: true });
    writeFileSync(join(broken, 'comparison.json'), '{not json');
    const listed = await runCaptured(['ab', 'ls'], world.repo.dir, { env: world.repo.env });
    expect(listed.code).toBe(EXIT_OK);
    const rows = listed.stdout.trimEnd().split('\n');
    expect(rows).toHaveLength(3);
    expect(rows.find((r) => r.startsWith('ab-broken'))).toContain('?');
    expect(rows.some((r) => r.includes('effort=low'))).toBe(true);
    expect(listed.stderr).toContain('ab-broken');
  });
}, 180_000);

test('a call whose recorded in/ lacks a required binding is refused before anything is written', async () => {
  await inWorld(async (world) => {
    rmSync(join(world.runDir, '01-spec', 'call-1', 'in', 'brief.md'));
    const ran = await world.ab(['spec', '--variant', 'effort=low', '-n', '1', '--yes']);
    expect(ran.code).toBe(EXIT_REFUSED);
    expect(ran.stderr).toContain('brief');
    expect(existsSync(join(world.runDir, 'comparisons'))).toBe(false);
  });
}, 180_000);

test('a throw once trials have started stores the comparison as failed, with when it finished', async () => {
  await inWorld(async (world) => {
    const sail = join(world.repo.dir, '.sail');
    const definitions = join(import.meta.dir, '..', '..', 'src', 'adapters', 'fake', 'definitions.ts');
    // The fake workspace, but a trial's run ref can't be removed: runTrial's cleanup throws after the trial ran.
    writeFileSync(
      join(sail, 'stuck-workspace.ts'),
      [
        `import { fakeAdapters } from ${JSON.stringify(definitions)};`,
        'const inner = fakeAdapters.workspace;',
        'export default {',
        '  ...inner,',
        '  create: async (options, context) => {',
        '    const port = await inner.create(options, context);',
        '    return {',
        '      ...port,',
        "      release: async (ref, keep) => ({ ...(await port.release(ref, keep)), ref: 'refs/sail/runs/stuck' }),",
        "      removeRunRef: async () => { throw new Error('the run ref is locked'); },",
        '    };',
        '  },',
        '};',
      ].join('\n'),
    );
    const config = join(sail, 'project.yaml');
    writeFileSync(
      config,
      readFileSync(config, 'utf8').replace('workspace: { use: fake }', 'workspace: { use: ./stuck-workspace.ts }'),
    );
    const ran = await world.ab(['spec', '--variant', 'effort=low', '-n', '1', '--yes']);
    expect(ran.code).not.toBe(EXIT_OK);
    const [stored] = world.comparisons();
    expect(stored?.status).toBe('failed');
    expect(stored?.finishedAt).toBeString();
    expect(validateDocument('sail.comparison.v1', stored)).toEqual([]);
  });
}, 180_000);
