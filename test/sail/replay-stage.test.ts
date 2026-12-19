// The review's set-replay stage lays the changed files over the run's own definition and scores the set under both.
import { expect, test } from 'bun:test';
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeOwnSail } from '../helpers/own-sail';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '../..');
const lib = (await import(join(ROOT, 'packages/sail-workflows/stages/set-replay/definition.mjs'))) as {
  layDefinition(
    sources: Record<string, string>,
    paths: string[],
    read: (path: string) => string | null,
    outRoot: string,
  ): void;
};
const gate = (await import(join(ROOT, '.sail/lib/gate-files.mjs'))) as { isGateFile(path: string): boolean };
const PROMPT = 'packages/sail-workflows/stages/review-bugs/prompt.md';

test('layDefinition keeps every other file, writes the named head text and removes a deleted file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lay-'));
  const base = join(dir, 'base');
  mkdirSync(join(base, 'stages/a'), { recursive: true });
  writeFileSync(join(base, 'stages/a/prompt.md'), 'old\n');
  writeFileSync(join(base, 'stages/a/gone.md'), 'bye\n');
  writeFileSync(join(base, 'keep.txt'), 'same\n');
  const out = join(dir, 'out');
  const heads: Record<string, string | null> = { '.sail/stages/a/prompt.md': 'new\n', '.sail/stages/a/gone.md': null };
  lib.layDefinition({ '.sail/': base }, Object.keys(heads), (path) => heads[path] ?? null, out);
  expect(readFileSync(join(out, '.sail/stages/a/prompt.md'), 'utf8')).toBe('new\n');
  expect(existsSync(join(out, '.sail/stages/a/gone.md'))).toBe(false);
  expect(readFileSync(join(out, '.sail/keep.txt'), 'utf8')).toBe('same\n');
  expect(readFileSync(join(base, 'stages/a/prompt.md'), 'utf8')).toBe('old\n');
});

test('layDefinition refuses a path outside its sources and one holding ..', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lay-'));
  mkdirSync(join(dir, 'base'));
  const sources = { '.sail/': join(dir, 'base'), 'packages/sail-workflows/': join(dir, 'base') };
  for (const path of ['../x', 'src/a.ts', '.sail/../x', 'packages/other/a.md']) {
    expect(() => lib.layDefinition(sources, [path], () => 'x', join(dir, 'out'))).toThrow(path);
  }
});

test('layDefinition lays a path of the workflow package over its copy, beside the .sail/ one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lay-'));
  mkdirSync(join(dir, 'sail'));
  mkdirSync(join(dir, 'package/stages/a'), { recursive: true });
  writeFileSync(join(dir, 'package/stages/a/prompt.md'), 'old\n');
  const sources = { '.sail/': join(dir, 'sail'), 'packages/sail-workflows/': join(dir, 'package') };
  const out = join(dir, 'out');
  lib.layDefinition(sources, ['packages/sail-workflows/stages/a/prompt.md'], () => 'new\n', out);
  expect(readFileSync(join(out, 'packages/sail-workflows/stages/a/prompt.md'), 'utf8')).toBe('new\n');
  expect(existsSync(join(out, '.sail'))).toBe(true);
  expect(readFileSync(join(dir, 'package/stages/a/prompt.md'), 'utf8')).toBe('old\n');
});

// A scoring command on a fake: it reports a lower agreement for a definition whose review-bugs prompt says `changed`.
const COMMAND = `
import { readFileSync } from 'node:fs';
const prompt = readFileSync('packages/sail-workflows/stages/review-bugs/prompt.md', 'utf8');
const cap = JSON.parse(readFileSync('.sail/replay/cap.json', 'utf8')).maxUsd;
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.CAPS_LOG, cap + '\\n');
console.log('replay: 2 entries, 1 trial each, estimate $1.0000 of cap $' + cap);
console.log('e1 done $0.5000 agrees');
console.log('e2 done $0.5000 ' + (prompt.includes('REPLAY-MARKER') ? 'differs' : 'agrees'));
console.log('agreement ' + (prompt.includes('REPLAY-MARKER') ? '1/2 (50%)' : '2/2 (100%)'));
console.log('pass rate 2/2 (100%)');
console.log('$ per run $0.4000 (2 runs)');
console.log('replay: clean');
`;

/**
 * The run's own definition: a copy of `.sail/`, and of the workflow package, `$SAIL_PACKAGE`, as they were before the
 * pull request's head.
 */
function definition(repo: TempRepo): string {
  const copy = join(repo.home, 'definition');
  cpSync(join(repo.dir, '.sail'), copy, { recursive: true });
  cpSync(join(repo.dir, 'packages/sail-workflows'), join(repo.home, 'package'), { recursive: true });
  return join(copy, 'project.yaml');
}

function stage(repo: TempRepo, config: string, paths: string[], extra: Record<string, string> = {}) {
  const changes = join(repo.home, 'changes');
  writeFileSync(changes, JSON.stringify({ paths }));
  const command = join(repo.home, 'score.mjs');
  writeFileSync(command, COMMAND);
  const child = Bun.spawnSync([join(repo.dir, 'packages/sail-workflows/stages/set-replay/run.sh')], {
    cwd: repo.dir,
    env: {
      ...repo.env,
      SAIL_BUN: process.execPath,
      SAIL_CONFIG: config,
      SAIL_PACKAGE: existsSync(join(repo.home, 'package'))
        ? join(repo.home, 'package')
        : join(repo.dir, 'packages/sail-workflows'),
      CAPS_LOG: join(repo.home, 'caps.log'),
      INPUT_CHANGES: changes,
      TMPDIR: repo.home,
      CALL: '1',
      STAGE: 'set-replay',
      SAIL_REPLAY_SET: command,
      ...extra,
    },
  });
  return { code: child.exitCode, output: JSON.parse(child.stdout.toString().trim().split('\n').at(-1) || 'null') };
}
function head(repo: TempRepo): void {
  appendFileSync(join(repo.dir, PROMPT), '\nREPLAY-MARKER\n');
  repo.git('add', PROMPT);
  repo.git('commit', '-qm', 'change');
}

test('the stage scores the base and the changed definition and reports what dropped', async () => {
  await withTempRepo((repo) => {
    writeOwnSail(repo, { workflowPackage: true });
    const config = definition(repo);
    head(repo);
    const run = stage(repo, config, [PROMPT]);
    expect(run.code).toBe(0);
    expect(run.output).toEqual({
      paths: [PROMPT],
      clean: true,
      reason: null,
      base: { agreement: 1, passRate: 1, costPerRun: 0.4 },
      changed: { agreement: 0.5, passRate: 1, costPerRun: 0.4 },
      dropped: ['agreement'],
      costMarginPercent: 20,
      capUsd: 10,
      spentUsd: 2,
    });
  });
});

test('the base replay runs under the cap and the changed one under what is left of it', async () => {
  await withTempRepo((repo) => {
    writeOwnSail(repo, { workflowPackage: true });
    writeFileSync(join(repo.dir, '.sail/replay/cap.json'), JSON.stringify({ maxUsd: 100 }));
    const config = definition(repo);
    head(repo);
    expect(stage(repo, config, [PROMPT]).output.clean).toBe(true);
    expect(readFileSync(join(repo.home, 'caps.log'), 'utf8')).toBe('10\n9\n');
    expect(JSON.parse(readFileSync(join(repo.dir, '.sail/replay/cap.json'), 'utf8'))).toEqual({ maxUsd: 100 });
  });
});

test('the scoring command is sail’s own, from the sail on the PATH, never the workspace’s', async () => {
  await withTempRepo((repo) => {
    writeOwnSail(repo, { workflowPackage: true });
    const config = definition(repo);
    // The pull request's head carries a scoring command of its own, which must never run.
    mkdirSync(join(repo.dir, 'scripts'), { recursive: true });
    const planted = join(repo.home, 'planted.log');
    writeFileSync(
      join(repo.dir, 'scripts/replay-set.ts'),
      `require('node:fs').writeFileSync(${JSON.stringify(planted)}, 'ran');console.log('replay: clean');\n`,
    );
    repo.git('add', 'scripts/replay-set.ts');
    head(repo);
    // sail's own package: its bin/sail is what the engine puts on a script step's PATH.
    const sail = join(repo.home, 'sail-package');
    mkdirSync(join(sail, 'bin'), { recursive: true });
    mkdirSync(join(sail, 'scripts'), { recursive: true });
    writeFileSync(join(sail, 'bin/sail'), '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(join(sail, 'scripts/replay-set.ts'), COMMAND);
    const run = stage(repo, config, [PROMPT], {
      SAIL_REPLAY_SET: '',
      PATH: `relative/bin:${join(sail, 'bin')}:${repo.env.PATH}`,
    });
    expect(existsSync(planted)).toBe(false);
    expect(run.output.clean).toBe(true);
    expect(run.output.dropped).toEqual(['agreement']);
  });
});

test('with no sail on the PATH the replay is not clean, and the workspace’s command does not run', async () => {
  await withTempRepo((repo) => {
    writeOwnSail(repo, { workflowPackage: true });
    const config = definition(repo);
    mkdirSync(join(repo.dir, 'scripts'), { recursive: true });
    writeFileSync(join(repo.dir, 'scripts/replay-set.ts'), "console.log('replay: clean');\n");
    head(repo);
    const run = stage(repo, config, [PROMPT], { SAIL_REPLAY_SET: '', PATH: '/usr/bin:/bin' });
    expect(run.output.clean).toBe(false);
    expect(run.output.reason).toContain('no sail on the PATH');
  });
});

test('a replay set the command cannot score is not clean, with the reason and no scores', async () => {
  await withTempRepo((repo) => {
    writeOwnSail(repo, { workflowPackage: true });
    const config = definition(repo);
    head(repo);
    const run = stage(repo, config, [PROMPT], { SAIL_REPLAY_SET: join(repo.home, 'missing.mjs') });
    expect(run.code).toBe(0);
    expect(run.output.clean).toBe(false);
    expect(run.output.reason).toContain('missing.mjs is missing');
    expect(run.output.base).toBeNull();
    expect(run.output.changed).toBeNull();
  });
});

test('a scoring command that ends not clean gives its own message', async () => {
  await withTempRepo((repo) => {
    writeOwnSail(repo, { workflowPackage: true });
    const config = definition(repo);
    head(repo);
    const command = join(repo.home, 'bad.mjs');
    writeFileSync(
      command,
      "console.log('replay: not clean: passed the cap: spent $2 over the cap $1');process.exit(1);\n",
    );
    const run = stage(repo, config, [PROMPT], { SAIL_REPLAY_SET: command });
    expect(run.code).toBe(0);
    expect(run.output.reason).toBe('replay: not clean: passed the cap: spent $2 over the cap $1');
  });
});

test('the replays together passing the cap are not clean', async () => {
  await withTempRepo((repo) => {
    writeOwnSail(repo, { workflowPackage: true });
    writeFileSync(
      join(repo.dir, 'packages/sail-workflows/lib/review/replay-limits.json'),
      JSON.stringify({ costMarginPercent: 20, capUsd: 1.5 }),
    );
    const config = definition(repo);
    head(repo);
    const run = stage(repo, config, [PROMPT]);
    expect(run.output.clean).toBe(false);
    expect(run.output.reason).toBe('the replays spent $2.00, over the cap of $1.50');
  });
});

test('a seeded fake plays its report instead of scoring', async () => {
  await withTempRepo((repo) => {
    writeOwnSail(repo, { workflowPackage: true });
    const seed = join(repo.dir, '.sail/fake/scripts');
    mkdirSync(seed, { recursive: true });
    writeFileSync(join(seed, 'set-replay.json'), JSON.stringify([{ exit: 0, output: { paths: ['x'], clean: false } }]));
    const run = stage(repo, join(repo.dir, '.sail/project.yaml'), [PROMPT]);
    expect(run).toEqual({ code: 0, output: { paths: ['x'], clean: false } });
  });
});

test('every file of the set-replay stage but a prompt is a gate file', () => {
  for (const file of ['replay.mjs', 'definition.mjs', 'run.sh', 'stage.ts'])
    expect(gate.isGateFile(`packages/sail-workflows/stages/set-replay/${file}`)).toBe(true);
});

test('the real scoring command on a definition with no replay set ends not clean, with its message', async () => {
  await withTempRepo((repo) => {
    writeOwnSail(repo, { workflowPackage: true });
    rmSync(join(repo.dir, '.sail/replay'), { recursive: true });
    const config = definition(repo);
    head(repo);
    const run = stage(repo, config, [PROMPT], { SAIL_REPLAY_SET: join(ROOT, 'scripts/replay-set.ts') });
    expect(run.code).toBe(0);
    expect(run.output.clean).toBe(false);
    expect(run.output.reason).toStartWith('replay: not clean: cannot finish:');
    expect(run.output.base).toBeNull();
    expect(run.output.changed).toBeNull();
  });
});
