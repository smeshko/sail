// The review's criteria stage picks the criteria files whose paths a pull request changes, on the run's own `.sail/`.
import { expect, test } from 'bun:test';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { matchesGlob } from '../../src/sdk/globs';
import { OWN_PACKAGE, writeOwnSail } from '../helpers/own-sail';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '../..');
const lib = (await import(join(ROOT, 'packages/sail-workflows/stages/criteria/criteria.mjs'))) as {
  matches(path: string, globs: string[]): boolean;
  parseCriteriaFile(text: string, file: string): { file: string; paths: string[]; criteria: Record<string, unknown>[] };
  pickCriteria(
    files: { file: string; paths: string[]; criteria: Record<string, unknown>[] }[],
    changed: string[],
    matches: (path: string, globs: string[]) => boolean,
  ): { files: string[]; criteria: Record<string, unknown>[] };
};

const FIXTURE = (id: string, rule = 'A rule.', extra = '', paths = ['src/a/**']) =>
  [
    '---',
    `paths: ${JSON.stringify(paths)}`,
    'criteria:',
    `  - id: ${id}`,
    `    rule: ${JSON.stringify(rule)}`,
    '    evidence: "Show it."',
    ...(extra ? [`    ${extra}`] : []),
    '---',
    '',
    'Prose.',
    '',
  ].join('\n');

test('matches follows the glob rules: * in a segment, ** across, ! excludes', () => {
  expect(lib.matches('src/a/b.ts', ['src/a/*.ts'])).toBe(true);
  expect(lib.matches('src/a/b/c.ts', ['src/a/*.ts'])).toBe(false);
  expect(lib.matches('src/a/b/c.ts', ['src/a/**'])).toBe(true);
  expect(lib.matches('src/a/b.ts', ['src/**', '!src/a/**'])).toBe(false);
  expect(lib.matches('x.ts', [])).toBe(false);
});

test('a file parses to its paths and criteria, with always defaulting to false', () => {
  const parsed = lib.parseCriteriaFile(FIXTURE('one-rule'), '.sail/expertise/x.md');
  expect(parsed).toEqual({
    file: '.sail/expertise/x.md',
    paths: ['src/a/**'],
    criteria: [{ id: 'one-rule', rule: 'A rule.', evidence: 'Show it.', always: false }],
  });
});

test('a file with no frontmatter, a missing evidence or a bad id throws naming the file', () => {
  expect(() => lib.parseCriteriaFile('# no frontmatter\n', '.sail/expertise/a.md')).toThrow('.sail/expertise/a.md');
  const noEvidence = '---\npaths: [a]\ncriteria:\n  - id: x\n    rule: r\n---\n';
  expect(() => lib.parseCriteriaFile(noEvidence, '.sail/expertise/b.md')).toThrow(/\.sail\/expertise\/b\.md.*evidence/);
  expect(() => lib.parseCriteriaFile(FIXTURE('Not_Kebab'), '.sail/expertise/c.md')).toThrow(/c\.md.*Not_Kebab/);
  const noPaths = '---\ncriteria:\n  - id: x\n    rule: r\n    evidence: e\n---\n';
  expect(() => lib.parseCriteriaFile(noPaths, '.sail/expertise/d.md')).toThrow(/d\.md.*paths/);
});

test('a criterion marked always is picked for a change that matches no file', () => {
  const files = [
    lib.parseCriteriaFile(FIXTURE('matched'), 'a.md'),
    lib.parseCriteriaFile(FIXTURE('everywhere', 'Rule.', 'always: true'), 'b.md'),
  ];
  const picked = lib.pickCriteria(files, ['notes.txt'], lib.matches);
  expect(picked.criteria.map((each) => each.id)).toEqual(['everywhere']);
  expect(picked.files).toEqual(['b.md']);
});

test('two files holding one id throw, naming both', () => {
  const files = [lib.parseCriteriaFile(FIXTURE('same'), 'a.md'), lib.parseCriteriaFile(FIXTURE('same'), 'b.md')];
  expect(() => lib.pickCriteria(files, ['src/a/x.ts'], lib.matches)).toThrow(/same.*a\.md.*b\.md/);
});

function put(repo: TempRepo, path: string, text: string): void {
  mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
  writeFileSync(join(repo.dir, path), text);
}
function commit(repo: TempRepo, ...paths: string[]): string {
  repo.git('add', ...paths);
  repo.git('commit', '-qm', 'change');
  return repo.git('rev-parse', 'HEAD').trim();
}
function stage(repo: TempRepo, base: string) {
  const input = join(repo.home, 'base');
  writeFileSync(input, base);
  const child = Bun.spawnSync([join(OWN_PACKAGE, 'stages/criteria/run.sh')], {
    cwd: repo.dir,
    env: {
      ...repo.env,
      SAIL_BUN: process.execPath,
      SAIL_CONFIG: join(repo.dir, '.sail/project.yaml'),
      SAIL_PACKAGE: OWN_PACKAGE,
      INPUT_BASE: input,
    },
  });
  return {
    code: child.exitCode,
    stderr: child.stderr.toString(),
    output: JSON.parse(child.stdout.toString() || 'null') as {
      changed: number;
      files: string[];
      criteria: { id: string; rule: string; file: string }[];
    } | null,
  };
}
const ids = (result: ReturnType<typeof stage>) => result.output?.criteria.map((each) => each.id);

test('the stage picks by the paths changed since the base', async () => {
  await withTempRepo((repo) => {
    writeOwnSail(repo);
    const start = repo.git('rev-parse', 'HEAD').trim();
    put(repo, 'schemas/sail.demo.v1.json', '{}');
    commit(repo, 'schemas/sail.demo.v1.json');
    const schema = stage(repo, start);
    expect(schema.code).toBe(0);
    expect(ids(schema)).toEqual(['on-disk-clean-break']);
    expect(schema.output?.files).toEqual(['.sail/expertise/on-disk-state.md']);

    put(repo, 'src/watch/dispatch.ts', '// x\n');
    commit(repo, 'src/watch/dispatch.ts');
    expect(ids(stage(repo, start))).toEqual(['on-disk-clean-break', 'start-paths-covered']);
  });
});

test('a change touching only notes picks nothing', async () => {
  await withTempRepo((repo) => {
    writeOwnSail(repo);
    const start = repo.git('rev-parse', 'HEAD').trim();
    put(repo, 'notes.txt', 'n');
    commit(repo, 'notes.txt');
    const result = stage(repo, start);
    expect(result.code).toBe(0);
    expect(result.output).toEqual({ changed: 1, files: [], criteria: [] });
  });
});

test('editing a criteria file changes what the same head picks', async () => {
  await withTempRepo((repo) => {
    writeOwnSail(repo);
    put(repo, '.sail/expertise/demo.md', FIXTURE('demo-rule', 'First wording.'));
    const start = commit(repo, '.sail/expertise/demo.md');
    put(repo, 'src/a/x.ts', '// x\n');
    commit(repo, 'src/a/x.ts');
    expect(stage(repo, start).output?.criteria[0]).toMatchObject({ id: 'demo-rule', rule: 'First wording.' });
    put(repo, '.sail/expertise/demo.md', FIXTURE('demo-rule', 'Second wording.'));
    expect(stage(repo, start).output?.criteria[0]).toMatchObject({ rule: 'Second wording.' });
    put(repo, '.sail/expertise/demo.md', FIXTURE('demo-rule', 'Second wording.', '', ['other/**']));
    expect(ids(stage(repo, start))).toEqual([]);
  });
});

test('a duplicate id, a file with no frontmatter and a criterion with no evidence exit 1 naming the file', async () => {
  await withTempRepo((repo) => {
    writeOwnSail(repo);
    const start = repo.git('rev-parse', 'HEAD').trim();
    put(repo, 'src/a/x.ts', '// x\n');
    commit(repo, 'src/a/x.ts');
    put(repo, '.sail/expertise/dup.md', readFileSync(join(repo.dir, '.sail/expertise/on-disk-state.md'), 'utf8'));
    const dup = stage(repo, start);
    expect(dup.code).toBe(1);
    expect(dup.stderr).toContain('on-disk-clean-break');
    expect(dup.stderr).toContain('.sail/expertise/dup.md');
    expect(dup.stderr).toContain('.sail/expertise/on-disk-state.md');
    put(repo, '.sail/expertise/dup.md', '# nothing\n');
    const bare = stage(repo, start);
    expect(bare.code).toBe(1);
    expect(bare.stderr).toContain('.sail/expertise/dup.md');
    put(repo, '.sail/expertise/dup.md', '---\npaths: [a]\ncriteria:\n  - id: x\n    rule: r\n---\n');
    const missing = stage(repo, start);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toMatch(/dup\.md.*evidence/);
  });
});

test('a .sail with no expertise folder picks nothing and exits 0', async () => {
  await withTempRepo((repo) => {
    writeOwnSail(repo);
    const start = repo.git('rev-parse', 'HEAD').trim();
    // The run's own `.sail/` is a copy without the folder.
    const copy = join(repo.home, 'copy');
    Bun.spawnSync(['cp', '-R', join(repo.dir, '.sail'), copy]);
    Bun.spawnSync(['rm', '-r', join(copy, 'expertise')]);
    put(repo, 'schemas/x.json', '{}');
    commit(repo, 'schemas/x.json');
    const input = join(repo.home, 'base');
    writeFileSync(input, start);
    const child = Bun.spawnSync([join(OWN_PACKAGE, 'stages/criteria/run.sh')], {
      cwd: repo.dir,
      env: {
        ...repo.env,
        SAIL_BUN: process.execPath,
        SAIL_CONFIG: join(copy, 'project.yaml'),
        SAIL_PACKAGE: OWN_PACKAGE,
        INPUT_BASE: input,
      },
    });
    expect(child.exitCode).toBe(0);
    expect(JSON.parse(child.stdout.toString())).toEqual({ changed: 1, files: [], criteria: [] });
  });
});

test('the two shipped files parse, with unique kebab-case ids and paths that still pick them', () => {
  const read = (name: string) => {
    const path = `.sail/expertise/${name}.md`;
    return lib.parseCriteriaFile(readFileSync(join(ROOT, path), 'utf8'), path);
  };
  const files = [read('starting-runs'), read('on-disk-state')];
  expect(files.flatMap((each) => each.criteria.map((c) => c.id))).toEqual([
    'start-paths-covered',
    'on-disk-clean-break',
  ]);
  expect(lib.pickCriteria(files, ['schemas/sail.demo.v1.json'], lib.matches).criteria.map((c) => c.id)).toEqual([
    'on-disk-clean-break',
  ]);
  expect(lib.pickCriteria(files, ['src/watch/dispatch.ts'], lib.matches).criteria.map((c) => c.id)).toEqual([
    'start-paths-covered',
  ]);
  expect(lib.pickCriteria(files, ['src/engine/journal.ts'], lib.matches).criteria.map((c) => c.id)).toEqual([
    'on-disk-clean-break',
  ]);
});

test('every file under .sail/expertise parses, and no id is held twice', () => {
  const dir = join(ROOT, '.sail', 'expertise');
  const files = readdirSync(dir)
    .filter((name) => name.endsWith('.md'))
    .map((name) => lib.parseCriteriaFile(readFileSync(join(dir, name), 'utf8'), `.sail/expertise/${name}`));
  expect(files.length).toBeGreaterThan(0);
  expect(() => lib.pickCriteria(files, [], lib.matches)).not.toThrow();
});

test("matches agrees with sail's matchesGlob, which memory entries use, on every glob and path of a table", () => {
  const globs = [
    ['src/a/*.ts'],
    ['src/a/**'],
    ['**/*.ts'],
    ['src/**/x.ts'],
    ['src/?.ts'],
    ['src?x.ts'],
    ['schemas/sail.*.v1.json'],
    ['src/**', '!src/a/**'],
    ['!src/**'],
    ['a+b/(c).md'],
    ['{a,b}.md'],
    [],
  ];
  const paths = [
    'src/a/b.ts',
    'src/a/b/c.ts',
    'src/x.ts',
    'src/b/x.ts',
    'x.ts',
    'schemas/sail.run.v1.json',
    'a+b/(c).md',
    '{a,b}.md',
    'a.md',
  ];
  for (const list of globs)
    for (const path of paths)
      expect([list, path, lib.matches(path, list)]).toEqual([list, path, matchesGlob(path, list)]);
});
