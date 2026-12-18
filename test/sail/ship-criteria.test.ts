// The ship criteria library: `shipCheck` on changes, `parseNumstat`, and the excluded list's paths.
import { expect, test } from 'bun:test';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OWN_PACKAGE } from '../helpers/own-sail';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '..', '..');

interface Change {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
}
interface Check {
  ok: boolean;
  paths: string[];
  files: number;
  lines: number;
  missed: string[];
}
const lib = (await import(join(ROOT, 'packages', 'sail-workflows', 'lib', 'ship-criteria.mjs'))) as {
  EXCLUDED: { path: string; why: string }[];
  parseNumstat(text: string): Change[];
  shipCheck(
    changes: Change[],
    isGateFile: (path: string) => boolean,
    excluded?: { path: string; why: string }[],
  ): Check;
};
// sail's own guard, which each stage hands in.
const { isGateFile } = (await import(join(ROOT, '.sail', 'lib', 'gate-files.mjs'))) as {
  isGateFile(path: string): boolean;
};
const shipCheck = (changes: Change[]) => lib.shipCheck(changes, isGateFile);

const change = (path: string, added = 1, deleted = 0, binary = false): Change => ({ path, added, deleted, binary });

test('shipCheck is ok for 3 files and 100 lines outside test/ plus any number of lines under test/', () => {
  const result = shipCheck([
    change('src/a.ts', 50, 10),
    change('src/b.ts', 20, 10),
    change('src/c.ts', 10, 0),
    change('test/a.test.ts', 900, 400),
  ]);
  expect(result.ok).toBe(true);
  expect(result.files).toBe(3);
  expect(result.lines).toBe(100);
  expect(result.missed).toEqual([]);
});

test("shipCheck takes a repository's own excluded paths in place of sail's", () => {
  const excluded = [{ path: 'db/', why: 'no change to the schema' }];
  const result = lib.shipCheck([change('db/schema.sql'), change('src/sdk/index.ts')], () => false, excluded);
  expect(result.missed).toEqual(['no change to the schema: db/schema.sql']);
});

test('shipCheck names a fourth file outside test/', () => {
  const result = shipCheck(['a', 'b', 'c', 'd'].map((name) => change(`src/${name}.ts`)));
  expect(result.ok).toBe(false);
  expect(result.missed).toEqual(['at most 3 files outside tests: it changes 4']);
});

test('shipCheck names a 101st changed line outside test/', () => {
  const result = shipCheck([change('src/a.ts', 100, 1)]);
  expect(result.missed).toEqual(['at most 100 changed lines outside tests: it changes 101']);
});

test('shipCheck names a binary file outside test/ and lets one under test/ be', () => {
  expect(shipCheck([change('assets/a.png', 0, 0, true)]).missed).toEqual([
    'no binary file outside tests: assets/a.png',
  ]);
  expect(shipCheck([change('test/a.png', 0, 0, true)]).ok).toBe(true);
});

test('shipCheck names each excluded path with the reason of its group', () => {
  for (const entry of lib.EXCLUDED) {
    const path = entry.path.endsWith('/') ? `${entry.path}x.ts` : entry.path;
    const result = shipCheck([change(path)]);
    expect(result.ok).toBe(false);
    expect(result.missed).toEqual([`${entry.why}: ${path}`]);
  }
});

test("shipCheck excludes every path review's on-disk-state criteria file names, so the two lists can't drift", async () => {
  const { parseCriteriaFile } = await import(
    join(ROOT, 'packages', 'sail-workflows', 'stages', 'criteria', 'criteria.mjs')
  );
  const file = '.sail/expertise/on-disk-state.md';
  const { paths } = parseCriteriaFile(readFileSync(join(ROOT, file), 'utf8'), file) as { paths: string[] };
  expect(paths.length).toBeGreaterThan(5);
  const shipped = paths.map((path) => path.replace('**', 'x.json')).filter((path) => shipCheck([change(path)]).ok);
  expect(shipped).toEqual([]);
});

test('shipCheck names each harness adapter file that decides a tool call as a guardrail', () => {
  for (const path of [
    'src/adapters/claude-code/gate.ts',
    'src/adapters/claude-code/tool-call.ts',
    'src/adapters/claude-code/command-check.ts',
    'src/adapters/pi/gate.ts',
    'src/adapters/pi/tool-call.ts',
  ]) {
    expect(shipCheck([change(path)]).missed).toEqual([`no change to permissions or guardrails: ${path}`]);
  }
});

test('shipCheck names a gate file as a gate file', () => {
  expect(shipCheck([change('.github/workflows/verify.yml')]).missed).toEqual([
    'no change to a gate file: .github/workflows/verify.yml',
  ]);
});

test('parseNumstat reads added, deleted, binary files and a path with a tab', () => {
  const text = '3\t1\tsrc/a.ts\0-\t-\tassets/a.png\0\0'.concat('2\t0\tsrc/x\ty.ts\0');
  expect(lib.parseNumstat(text)).toEqual([
    { path: 'src/a.ts', added: 3, deleted: 1, binary: false },
    { path: 'assets/a.png', added: 0, deleted: 0, binary: true },
    { path: 'src/x\ty.ts', added: 2, deleted: 0, binary: false },
  ]);
});

test('every literal file path and folder in EXCLUDED exists in the repository', () => {
  for (const entry of lib.EXCLUDED) expect(existsSync(join(ROOT, entry.path))).toBe(true);
});

/** A `.sail/` stub on a real git workspace, so the stage's run.sh runs the script rather than playing a fake. */
function stubSail(repo: TempRepo): string {
  const sail = mkdtempSync(join(repo.home, 'sail-'));
  mkdirSync(join(sail, 'lib'));
  for (const name of ['gate-files.mjs']) {
    cpSync(join(ROOT, '.sail', 'lib', name), join(sail, 'lib', name));
  }
  writeFileSync(join(sail, 'project.yaml'), 'adapters:\n  workspace: { use: git-worktree }\n');
  return sail;
}

/** Commits `files` on top of `origin/staging` in `repo`, then runs the stage's run.sh. */
function runStage(repo: TempRepo, files: Record<string, string>): { code: number; output: Check } {
  repo.git('update-ref', 'refs/remotes/origin/staging', 'HEAD');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(repo.dir, path, '..'), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
    repo.git('add', path);
  }
  if (Object.keys(files).length > 0) repo.git('commit', '-q', '-m', 'a change');
  const child = Bun.spawnSync(
    [join(ROOT, 'packages', 'sail-workflows', 'workflows', 'hotfix', 'stages', '03-ship-criteria', 'run.sh')],
    {
      cwd: repo.dir,
      env: {
        ...repo.env,
        SAIL_BUN: process.execPath,
        SAIL_CONFIG: join(stubSail(repo), 'project.yaml'),
        SAIL_PACKAGE: OWN_PACKAGE,
        STAGE: 'ship-criteria',
      },
    },
  );
  const lines = child.stdout.toString().trim().split('\n');
  return { code: child.exitCode ?? -1, output: JSON.parse(lines.at(-1) || 'null') };
}

test('the stage exits 0 for a fix of one file and a test', async () => {
  await withTempRepo((repo) => {
    const { code, output } = runStage(repo, { 'src/fix.ts': 'export {};\n', 'test/fix.test.ts': 'export {};\n' });
    expect(code).toBe(0);
    expect(output).toEqual({ ok: true, paths: ['src/fix.ts', 'test/fix.test.ts'], files: 1, lines: 1, missed: [] });
  });
}, 60_000);

test('the stage exits 1 naming the miss for a branch that changes src/sdk/index.ts', async () => {
  await withTempRepo((repo) => {
    const { code, output } = runStage(repo, { 'src/sdk/index.ts': 'export {};\n' });
    expect(code).toBe(1);
    expect(output.missed).toEqual(['no change to the SDK or its types: src/sdk/index.ts']);
  });
}, 60_000);
