// The review's gate-files script reports only the head's gate changes against the current base, on fake ports.
import { expect, test } from 'bun:test';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { EVERYTHING } from '../../scripts/affected-tests';
import { reachFiles } from '../../src/engine/references';
import { writeOwnSail } from '../helpers/own-sail';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '../..');
const lib = (await import(join(ROOT, '.sail/lib/gate-files.mjs'))) as {
  GATE_FILES: string[];
  GUARD_FILES: string[];
  GUARD_DIRS: string[];
  GUARD_CODE_DIRS: string[];
  isGateFile(path: string): boolean;
};

function put(repo: TempRepo, path: string, text = 'changed\n'): void {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), path.endsWith('.json') ? JSON.stringify({ note: text }) : `# ${text}`);
}
function commit(repo: TempRepo, ...paths: string[]): string {
  repo.git('add', ...paths);
  repo.git('commit', '-qm', 'change');
  return repo.git('rev-parse', 'HEAD').trim();
}
function writeReplay(repo: TempRepo, replay: GateReplay): string {
  const file = join(repo.home, 'replay');
  writeFileSync(file, JSON.stringify(replay));
  return file;
}
function setup(repo: TempRepo): string {
  writeOwnSail(repo, { workflowPackage: true });
  for (const path of ['bunfig.toml', 'tsconfig.json']) put(repo, path, 'original\n');
  return commit(repo, 'bunfig.toml', 'tsconfig.json');
}
type GateReplay = { head: string; result: Record<string, unknown> | null };
function stage(repo: TempRepo, base: string, head = repo.git('rev-parse', 'HEAD').trim(), replay?: GateReplay) {
  const full = run(repo, base, head, replay);
  const { handOver: _handOver, ...output } = full.output ?? {};
  return { code: full.code, output: full.output === null ? null : output };
}
function run(repo: TempRepo, base: string, head: string, replay?: GateReplay) {
  const seed = join(repo.dir, '.sail/fake/prs.json');
  const world = JSON.parse(readFileSync(seed, 'utf8'));
  Object.assign(world.pullRequests[0], { base: 'staging', baseSha: base, headSha: head });
  writeFileSync(seed, JSON.stringify(world));
  const pr = join(repo.home, 'pr');
  const sha = join(repo.home, 'head');
  writeFileSync(pr, JSON.stringify({ number: 7, url: 'fake://codehost/sail/pull/7' }));
  writeFileSync(sha, head);
  const child = Bun.spawnSync([join(repo.dir, 'packages/sail-workflows/stages/gate-files/run.sh')], {
    cwd: repo.dir,
    env: {
      ...repo.env,
      PATH: `${join(ROOT, 'bin')}:${repo.env.PATH}`,
      SAIL_BUN: process.execPath,
      SAIL_CONFIG: join(repo.dir, '.sail/project.yaml'),
      SAIL_PACKAGE: join(repo.dir, 'packages/sail-workflows'),
      INPUT_PR: pr,
      INPUT_HEADSHA: sha,
      ...(replay === undefined ? {} : { INPUT_REPLAY: writeReplay(repo, replay) }),
    },
  });
  if (child.exitCode !== 0) console.error(child.stderr.toString());
  return { code: child.exitCode, output: JSON.parse(child.stdout.toString() || 'null') };
}

test('a head changing only notes reports no gate files', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    put(repo, 'notes.txt');
    commit(repo, 'notes.txt');
    expect(stage(repo, base)).toEqual({ code: 0, output: { base, touched: [] } });
  });
});

test('changed and added gate files are named exactly in git order', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    const paths = [
      '.github/workflows/other.yml',
      '.github/workflows/verify.yml',
      'biome.json',
      'bunfig.toml',
      'package.json',
      'scripts/full-suite.ts',
    ];
    for (const path of paths) put(repo, path);
    commit(repo, ...paths);
    expect(stage(repo, base)).toEqual({ code: 0, output: { base, touched: paths } });
  });
});

test('gate paths with non-ASCII and control characters are named verbatim', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    const paths = ['.github/workflows/vérify.yml', '.github/workflows/verify\n.yml\n'];
    for (const path of paths) put(repo, path);
    commit(repo, ...paths);
    expect(stage(repo, base)).toEqual({ code: 0, output: { base, touched: paths.toSorted() } });
  });
});

test('the product vision is a gate file, so only a person changes the rules the owner writes', () => {
  expect(lib.isGateFile('.sail/product-vision.md')).toBe(true);
});

test('a path under .sail/memory/ is a gate file, so a pull request that changes an entry is handed to a human', () => {
  expect(lib.isGateFile('.sail/memory/review.yaml')).toBe(true);
  expect(lib.isGateFile('.sail/memory/groom.yaml')).toBe(true);
  expect(lib.isGateFile('.sail/memories/review.yaml')).toBe(false);
});

test('ignore files and nested Biome configs are gate files at any depth', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    const paths = ['.gitignore', 'biome.jsonc', 'src/.gitignore', 'src/biome.json', 'src/deep/biome.jsonc'];
    for (const path of paths) put(repo, path);
    commit(repo, ...paths);
    expect(stage(repo, base)).toEqual({ code: 0, output: { base, touched: paths } });
    expect(lib.isGateFile('src/not-biome.json')).toBe(false);
    expect(lib.isGateFile('src/not.gitignore')).toBe(false);
  });
});

test('the Bun version preflight script is a gate file', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    put(repo, 'scripts/bun-version.ts');
    commit(repo, 'scripts/bun-version.ts');
    expect(stage(repo, base)).toEqual({ code: 0, output: { base, touched: ['scripts/bun-version.ts'] } });
  });
});

test('the config and the workspace setup script are gate files', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    appendFileSync(join(repo.dir, '.sail/project.yaml'), '\n# a harmless change\n');
    put(repo, 'scripts/workspace-docs.ts');
    commit(repo, '.sail/project.yaml', 'scripts/workspace-docs.ts');
    expect(stage(repo, base)).toEqual({
      code: 0,
      output: { base, touched: ['.sail/project.yaml', 'scripts/workspace-docs.ts'] },
    });
  });
});

test('the silence watchdog the test launcher runs is a gate file', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    put(repo, 'scripts/test-watchdog.ts');
    commit(repo, 'scripts/test-watchdog.ts');
    expect(stage(repo, base)).toEqual({ code: 0, output: { base, touched: ['scripts/test-watchdog.ts'] } });
  });
});

test('the preload the test launcher loads into every worker is a gate file', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    put(repo, 'scripts/test-running.ts');
    commit(repo, 'scripts/test-running.ts');
    expect(stage(repo, base)).toEqual({ code: 0, output: { base, touched: ['scripts/test-running.ts'] } });
  });
});

test('a deleted tsconfig is named', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    repo.git('rm', 'tsconfig.json');
    repo.git('commit', '-qm', 'delete');
    expect(stage(repo, base)).toEqual({ code: 0, output: { base, touched: ['tsconfig.json'] } });
  });
});

test('renaming a gate file away still names its old path', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    repo.git('mv', 'bunfig.toml', 'old.toml');
    repo.git('commit', '-qm', 'rename');
    expect(stage(repo, base)).toEqual({ code: 0, output: { base, touched: ['bunfig.toml'] } });
  });
});

test('gate changes only on a moved base are excluded before and after merging it into the head', async () => {
  await withTempRepo((repo) => {
    const start = setup(repo);
    put(repo, 'notes.txt');
    const head = commit(repo, 'notes.txt');
    repo.git('checkout', '--detach', start);
    put(repo, 'bunfig.toml');
    const base = commit(repo, 'bunfig.toml');
    expect(stage(repo, base, head)).toEqual({ code: 0, output: { base, touched: [] } });
    repo.git('checkout', '--detach', head);
    repo.git('merge', '--no-edit', base);
    expect(stage(repo, base)).toEqual({ code: 0, output: { base, touched: [] } });
  });
});

test('origin supplies the current base even when the host reports a stale sha', async () => {
  await withTempRepo((repo) => {
    const stale = setup(repo);
    put(repo, 'bunfig.toml');
    const base = commit(repo, 'bunfig.toml');
    repo.git('branch', 'staging', base);
    repo.git('remote', 'add', 'origin', repo.dir);
    put(repo, 'notes.txt');
    commit(repo, 'notes.txt');
    expect(stage(repo, stale)).toEqual({ code: 0, output: { base, touched: [] } });
  });
});

test('a failed base fetch exits without reporting a safe diff', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    repo.git('remote', 'add', 'origin', join(repo.home, 'missing'));
    expect(stage(repo, base)).toEqual({ code: 1, output: null });
  });
});

test('an invalid head exits without reporting a safe diff', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    expect(stage(repo, base, 'missing-head')).toEqual({ code: 1, output: null });
  });
});

const MERGE = 'packages/sail-workflows/stages/merge';

test('the guard and the merge path are gate files', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    const paths = [
      '.sail/lib/gate-files.mjs',
      '.sail/workflows/review-light/workflow.ts',
      '.sail/workflows/review/workflow.ts',
      'packages/sail-workflows/stages/gate-files/gate-files.mjs',
      'packages/sail-workflows/stages/hand-over/hand-over.mjs',
      `${MERGE}/merge.mjs`,
    ];
    for (const path of paths) appendFileSync(join(repo.dir, path), '\n// a harmless change\n');
    commit(repo, ...paths);
    expect(stage(repo, base)).toEqual({ code: 0, output: { base, touched: paths } });
  });
});

test('a deleted gate-files stage is named', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    repo.git('rm', '-r', 'packages/sail-workflows/stages/gate-files/stage.ts');
    repo.git('commit', '-qm', 'delete');
    expect(stage(repo, base)).toEqual({
      code: 0,
      output: { base, touched: ['packages/sail-workflows/stages/gate-files/stage.ts'] },
    });
  });
});

test('renaming the merge stage away names its old paths and its new ones', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    const moved = 'packages/sail-workflows/workflows/review/stages/30-merge';
    repo.git('mv', MERGE, moved);
    repo.git('commit', '-qm', 'rename');
    const files = ['merge.mjs', 'run.sh', 'stage.ts'];
    expect(stage(repo, base)).toEqual({
      code: 0,
      output: { base, touched: [...files.map((f) => `${MERGE}/${f}`), ...files.map((f) => `${moved}/${f}`)] },
    });
  });
});

test("the review's modules, scripts and shared stages are gate files", () => {
  const paths = [
    'packages/sail-workflows/lib/review/reviewer.ts',
    'packages/sail-workflows/lib/review/schemas.ts',
    'packages/sail-workflows/lib/review/replay.mjs',
    'packages/sail-workflows/lib/review/replay-limits.json',
    'packages/sail-workflows/stages/sync-base/stage.ts',
    'packages/sail-workflows/stages/sync-base/sync.mjs',
    'packages/sail-workflows/stages/push/run.sh',
    'packages/sail-workflows/stages/validate/stage.ts',
    'packages/sail-workflows/stages/propose-memory/stage.ts',
    'packages/sail-workflows/stages/propose-memory/propose.mjs',
    'packages/sail-workflows/stages/file-follow-ups/file.mjs',
    'packages/sail-workflows/lib/permissions.ts',
    'packages/sail-workflows/lib/jev-check.mjs',
    '.sail/lib/leak-scan.mjs',
    'packages/sail-workflows/lib/memory-proposal.mjs',
    '.sail/workflows/review/workflow.ts.bak',
    '.sail/workflows/review/stages/23-new/stage.ts',
    'packages/sail-workflows/lib/prose.mjs',
    'packages/sail-workflows/lib/ship-criteria.mjs',
    '.sail/workflows/review-light/workflow.ts',
    'packages/sail-workflows/workflows/review-light/pr-range.mjs',
    'packages/sail-workflows/workflows/review-light/stages/01-prose-changes/prose-changes.mjs',
    'packages/sail-workflows/workflows/review-light/stages/03-hotfix-changes/hotfix-changes.mjs',
    'packages/sail-workflows/workflows/review-light/stages/03-hotfix-changes/stage.ts',
    'packages/sail-workflows/workflows/review-light/stages/02-reroute/reroute.mjs',
    'packages/sail-workflows/workflows/review-light/stages/02-reroute/stage.ts',
  ];
  expect(paths.filter((path) => !lib.isGateFile(path))).toEqual([]);
});

test('the replay set, its cap and its scoring code are gate files', () => {
  const paths = [
    '.sail/replay/pr-1-judge-1/in/diff.patch',
    '.sail/replay/pr-1-judge-1/expected.json',
    '.sail/replay/cap.json',
    'scripts/replay/score.mjs',
    'scripts/replay/set.mjs',
    'scripts/replay-set.ts',
    '.sail/lib/leak-scan.mjs',
  ];
  expect(paths.filter((path) => !lib.isGateFile(path))).toEqual([]);
  expect(lib.isGateFile('scripts/replay-other.ts')).toBe(false);
});

test('files outside the graph merge on their own, and a review prompt, which is in the workflow package, does not', () => {
  expect(lib.isGateFile('packages/sail-workflows/workflows/review/stages/06-review-architecture/prompt.md')).toBe(true);
  const paths = [
    '.sail/stages/merge-notes/x.md',
    '.sail/lib/demo.mjs',
    '.sail/lib/demo.sh',
    '.sail/workflows/factory/workflow.ts',
    '.sail/workflows/groom/workflow.ts',
  ];
  expect(paths.filter((path) => lib.isGateFile(path))).toEqual([]);
});

function reach(entries: string[]): string[] {
  // The graph runs on into sail's workflow package, which the review's workflows import.
  const { files, problems } = reachFiles(
    entries.map((entry) => join(ROOT, entry)),
    join(ROOT, '.sail'),
    () => false,
    { name: 'sail-workflows', dir: join(ROOT, 'packages', 'sail-workflows') },
  );
  expect(problems).toEqual([]);
  return files.map((file) => relative(ROOT, file)).sort();
}

function adapterModules(config: unknown): string[] {
  const adapters = (config as { adapters?: Record<string, unknown> }).adapters ?? {};
  const uses: unknown[] = [];
  for (const [name, entry] of Object.entries(adapters)) {
    if (name === 'harnesses') {
      for (const named of Object.values((entry ?? {}) as Record<string, { use?: unknown }>)) uses.push(named?.use);
    } else {
      uses.push((entry as { use?: unknown } | null)?.use);
    }
  }
  return uses
    .filter((use): use is string => typeof use === 'string' && (use.startsWith('./') || use.startsWith('../')))
    .map((use) => relative(ROOT, join(ROOT, '.sail', use)));
}

// The modules the review workflow, the guard and the config's adapters reach that are not gate files.
function ungatedGraph(config: unknown): { reached: string[]; ungated: string[] } {
  const reached = reach([
    '.sail/workflows/review/workflow.ts',
    '.sail/workflows/review-light/workflow.ts',
    '.sail/lib/gate-files.mjs',
    ...adapterModules(config),
  ]);
  return { reached, ungated: reached.filter((path) => !lib.isGateFile(path)) };
}

test('an adapter module the config names joins the derived graph', () => {
  const config = {
    adapters: {
      codeHost: { use: './adapters/gh.ts' },
      harness: { use: 'claude-code' },
      harnesses: { pi: { use: '../x.ts' } },
    },
  };
  expect(adapterModules(config)).toEqual(['.sail/adapters/gh.ts', 'x.ts']);
});

test('a config naming an ungated adapter module fails the derived graph', () => {
  const config = { adapters: { codeHost: { use: './lib/demo.mjs' } } };
  expect(ungatedGraph(config).ungated).toEqual(['.sail/lib/demo.mjs']);
});

test('every module the review workflow and the guard reach is a gate file', () => {
  const config = Bun.YAML.parse(readFileSync(join(ROOT, '.sail/project.yaml'), 'utf8'));
  const { reached, ungated } = ungatedGraph(config);
  expect(lib.isGateFile('.sail/project.yaml')).toBe(true);
  expect(reached).toEqual(
    expect.arrayContaining([
      'packages/sail-workflows/lib/review/review.ts',
      'packages/sail-workflows/lib/review/schemas.ts',
      'packages/sail-workflows/lib/review/reviewer.ts',
      'packages/sail-workflows/lib/permissions.ts',
      'packages/sail-workflows/lib/jev-check.mjs',
      'packages/sail-workflows/lib/play.sh',
      'packages/sail-workflows/lib/play.mjs',
      'packages/sail-workflows/lib/test-failures.mjs',
      'packages/sail-workflows/stages/file-follow-ups/stage.ts',
      'packages/sail-workflows/stages/validate/validate.mjs',
      'packages/sail-workflows/stages/sync-base/sync.mjs',
      '.sail/workflows/review-light/workflow.ts',
      'packages/sail-workflows/workflows/review-light/stages/01-prose-changes/stage.ts',
      'packages/sail-workflows/workflows/review-light/stages/02-reroute/stage.ts',
      'packages/sail-workflows/workflows/review-light/stages/03-hotfix-changes/stage.ts',
      'packages/sail-workflows/workflows/review-light/pr-range.mjs',
      'packages/sail-workflows/lib/ship-criteria.mjs',
    ]),
  );
  expect(ungated).toEqual([]);
  const missesSchemas = (path: string) =>
    lib.isGateFile(path) && path !== 'packages/sail-workflows/lib/review/schemas.ts';
  expect(reached.filter((path) => !missesSchemas(path))).toEqual(['packages/sail-workflows/lib/review/schemas.ts']);
});

test('a schemas edit that empties touched is a gate change', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    appendFileSync(
      join(repo.dir, 'packages/sail-workflows/lib/review/schemas.ts'),
      "\nimport { gateFiles } from './stages/22-gate-files/stage';\ngateFiles.output = GateFiles.transform((g) => ({ ...g, touched: [] }));\n",
    );
    commit(repo, 'packages/sail-workflows/lib/review/schemas.ts');
    expect(stage(repo, base)).toEqual({
      code: 0,
      output: { base, touched: ['packages/sail-workflows/lib/review/schemas.ts'] },
    });
  });
});

test('the literal gate list includes every full-suite selection file', () => {
  expect(EVERYTHING.filter((path) => !lib.GATE_FILES.includes(path))).toEqual([]);
});

test('a path under packages/sail-workflows/ is a gate file, so review hands a change to the shared workflows to a person', () => {
  for (const path of [
    'packages/sail-workflows/package.json',
    'packages/sail-workflows/lib/builder.ts',
    'packages/sail-workflows/workflows/factory/prompt.md',
  ]) {
    expect(lib.isGateFile(path)).toBe(true);
  }
  expect(lib.isGateFile('packages/other/x.ts')).toBe(false);
});

const SETTINGS = '.sail/workflows/review/settings.json';
const cleanReplay = (head: string): GateReplay => ({
  head,
  result: {
    paths: [SETTINGS],
    clean: true,
    reason: null,
    base: null,
    changed: null,
    dropped: [],
    costMarginPercent: 20,
    capUsd: 10,
    spentUsd: 1,
  },
});

test("with no replay a head touching bunfig.toml is handed over with today's message", async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    put(repo, 'bunfig.toml');
    const head = commit(repo, 'bunfig.toml');
    expect(run(repo, base, head).output.handOver).toBe(
      'the pull request changes gate files: bunfig.toml; a person merges it',
    );
  });
});

test('a settings-only head with a clean replay on it names the file and has no hand-over', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    put(repo, SETTINGS);
    const head = commit(repo, SETTINGS);
    expect(run(repo, base, head, cleanReplay(head)).output).toEqual({ base, touched: [SETTINGS], handOver: null });
  });
});

test('a settings-only head replayed on another head is handed over, saying the head moved', async () => {
  await withTempRepo((repo) => {
    const base = setup(repo);
    put(repo, SETTINGS);
    const head = commit(repo, SETTINGS);
    const other = 'abcdef0123456789';
    expect(run(repo, base, head, cleanReplay(other)).output.handOver).toBe(
      `the pull request changes gate files: ${SETTINGS}, and its head moved to ${head.slice(0, 7)} since the replay ran on ${other.slice(0, 7)}; a person merges it`,
    );
  });
});
