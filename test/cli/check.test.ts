// `sail check`, in process through run(): the lookup, project.yaml, the type-check and the definitions, in order.
import { expect, test } from 'bun:test';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import pkg from '../../package.json' with { type: 'json' };
import { jevListing } from '../../src/cli/commands/check';
import { EXIT_INTERNAL, EXIT_OK, EXIT_REFUSED } from '../../src/cli/exit-codes';
import { readConfig, settingsOf } from '../../src/engine/config';
import { editorDeclarations } from '../../src/engine/editor';
import { withCatalog } from '../helpers/catalog-harness';
import { edit, withSettings } from '../helpers/fixture';
import { copyPackageRepo } from '../helpers/package-repo';
import { dropReview, dropSweep } from '../helpers/review-fixture';
import { runCaptured } from '../helpers/run-captured';
import { copyRun, writeStub } from '../helpers/stub-workflow';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const inRepoFixture = join(import.meta.dir, '..', 'fixtures', 'repo');
const BROKEN = "s.files['spec.md'], feedback";

function copyFixture(repoDir: string): string {
  const sail = join(repoDir, '.sail');
  cpSync(join(inRepoFixture, '.sail'), sail, { recursive: true });
  return sail;
}

function subdirectory(repoDir: string): string {
  const deep = join(repoDir, 'src', 'deep');
  mkdirSync(deep, { recursive: true });
  return deep;
}

function nodeModulesAbove(dir: string): string[] {
  const found: string[] = [];
  for (let at = dirname(dir); ; at = dirname(at)) {
    if (existsSync(join(at, 'node_modules'))) found.push(at);
    if (dirname(at) === at) return found;
  }
}

/** Wires run.input where implement takes spec.md, and returns where tsc reports it: `line:column`. */
function breakBinding(sail: string): string {
  const workflow = join(sail, 'workflows', 'ticket-to-pr', 'workflow.ts');
  const mutated = readFileSync(workflow, 'utf8').replace(BROKEN, 'run.input, feedback');
  writeFileSync(workflow, mutated);
  const lines = mutated.split('\n');
  const index = lines.findIndex((text) => text.includes('spec: run.input'));
  return `${index + 1}:${(lines[index] ?? '').indexOf('spec: run.input') + 1}`;
}

test('check --list in the in-repo fixture groups its stages under its workflow, then lists the shared ones', async () => {
  expect(await runCaptured(['check', '--list'], inRepoFixture)).toEqual({
    code: EXIT_OK,
    stdout: [
      '.sail/ checked: 3 workflows, 12 stages',
      '',
      'workflows',
      '  review        intake ticket     .sail/workflows/review/workflow.ts',
      '    private',
      '      architecture  agent',
      '      coverage      agent',
      '      performance   agent',
      '      security      agent',
      '      side-effects  agent',
      '      style         agent',
      '  sweep         intake scheduled  .sail/workflows/sweep/workflow.ts',
      '    private',
      '      look          script',
      '  ticket-to-pr  intake ticket     .sail/workflows/ticket-to-pr/workflow.ts',
      '    private',
      '      publish       stage   describe (agent), open (script)',
      '      self-review   agent',
      '      spec          agent',
      '    shared',
      '      implement     agent',
      '      tests         script',
      '',
      'shared stages',
      '  implement  agent   used by ticket-to-pr  .sail/stages/implement/stage.ts',
      '  tests      script  used by ticket-to-pr  .sail/stages/tests/stage.ts',
      '',
    ].join('\n'),
    stderr: '',
  });
});

test('check --list orders private stages by folder, intake first, lists a multi-step stage with its steps, and marks a shared stage no one uses', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    dropReview(sail);
    dropSweep(sail);
    const write = (path: string, text: string) => {
      mkdirSync(dirname(join(sail, path)), { recursive: true });
      writeFileSync(join(sail, path), text);
    };
    const scriptStage = (name: string) =>
      `import { script, z } from 'sail';\nexport const ${name} = script('${name}', { run: './run.sh', output: z.object({}) });\n`;
    write('workflows/other/stages/20-spec/stage.ts', scriptStage('spec'));
    write('workflows/other/stages/10-lint/stage.ts', scriptStage('lint'));
    write('stages/format/stage.ts', scriptStage('format'));
    write(
      'workflows/other/intake.ts',
      "import { intake, script, z } from 'sail';\n" +
        'const Key = z.object({ key: z.string() });\n' +
        "const fetch = script('fetch', { run: './fetch.sh', output: Key });\n" +
        "export const ticketed = intake('ticketed', { accepts: ['ticket'], output: Key, steps: [fetch] });\n",
    );
    write(
      'workflows/other/workflow.ts',
      "import { workflow } from 'sail';\n" +
        "import { tests } from '../../stages/tests/stage';\n" +
        "import { ticketed } from './intake';\n" +
        "import { lint } from './stages/10-lint/stage';\n" +
        "import { spec } from './stages/20-spec/stage';\n\n" +
        "export default workflow('other', { intake: ticketed }, async (run) => {\n" +
        '  await run.stage(lint);\n' +
        '  await run.stage(spec);\n' +
        '  await run.stage(tests);\n' +
        '});\n',
    );
    expect(await runCaptured(['check', '--list'], repo.dir)).toEqual({
      code: EXIT_OK,
      stdout: [
        '.sail/ checked: 2 workflows, 8 stages',
        '',
        'workflows',
        '  other         intake ticketed  .sail/workflows/other/workflow.ts',
        '    private',
        '      ticketed     intake',
        '      lint         script',
        '      spec         script',
        '    shared',
        '      tests        script',
        '  ticket-to-pr  intake ticket    .sail/workflows/ticket-to-pr/workflow.ts',
        '    private',
        '      publish      stage   describe (agent), open (script)',
        '      self-review  agent',
        '      spec         agent',
        '    shared',
        '      implement    agent',
        '      tests        script',
        '',
        'shared stages',
        '  format     script  unused                       .sail/stages/format/stage.ts',
        '  implement  agent   used by ticket-to-pr         .sail/stages/implement/stage.ts',
        '  tests      script  used by other, ticket-to-pr  .sail/stages/tests/stage.ts',
        '',
      ].join('\n'),
      stderr: '',
    });
  });
});

/** `sail check --list` in a copy of the fixture whose config gains `jev` as `jev` says. */
async function listedWithJev(jev: string | undefined) {
  return await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    if (jev !== undefined) {
      const config = join(sail, 'project.yaml');
      const text = readFileSync(config, 'utf8');
      writeFileSync(
        config,
        text.replace('  workspace: { use: fake }\n', `  workspace: { use: fake }\n  jev: ${jev}\n`),
      );
    }
    return await runCaptured(['check', '--list'], repo.dir);
  });
}

test('check --list ends with a jev section naming the configured adapter and its model', async () => {
  const { code, stdout } = await listedWithJev('{ use: fake, model: jev-1.14.0 }');
  expect(code).toBe(EXIT_OK);
  expect(stdout.split('\n').slice(-4)).toEqual(['', 'jev', '  fake  jev-1.14.0', '']);
});

test("check --list says the adapter's default model when the config names none, and prints no jev section without adapters.jev", async () => {
  const defaulted = await listedWithJev('{ use: fake }');
  expect(defaulted.stdout.split('\n').slice(-3)).toEqual(['jev', "  fake  adapter's default model", '']);
  const without = await listedWithJev(undefined);
  expect(without.stdout).not.toContain('jev');
  expect(without.stdout.endsWith('\n')).toBe(true);
});

test("sail's own config pins the typesafe Jev to jev-1.14.0", () => {
  const config = readConfig(join(import.meta.dir, '..', '..', '.sail'));
  if ('issues' in config) throw new Error(JSON.stringify(config.issues));
  expect(jevListing(config)).toEqual(['', 'jev', '  typesafe  jev-1.14.0']);
});

test("sail's own config reads with no issue, and each alias sets effort, rank and a note and none sets a price", () => {
  const config = readConfig(join(import.meta.dir, '..', '..', '.sail'));
  if ('issues' in config) throw new Error(JSON.stringify(config.issues));
  expect(Object.keys(config.models).sort()).toEqual(['deep', 'default', 'fast', 'frontier']);
  for (const alias of ['default', 'deep', 'frontier', 'fast']) {
    const settings = settingsOf(config, alias);
    expect(settings.effort).toBeDefined();
    expect(settings.rank).toBe({ default: 'S', deep: 'S+', frontier: 'S+', fast: 'A' }[alias as 'default'] as 'S');
    expect(settings.note).toBeDefined();
    expect(settings).not.toHaveProperty('price');
  }
  expect(Object.values(config.models).map((alias) => (alias as { model: string }).model)).toEqual([
    'claude-sonnet-5-5',
    'claude-opus-5-5',
    // frontier is on Opus until Fable's weekly limit resets on 2026-12-22.
    'claude-opus-5-5',
    'claude-haiku-5-5',
  ]);
});

test("sail models over sail's own aliases lists deep, frontier, default, fast by tier and grade", async () => {
  await withTempRepo(async (repo) => {
    cpSync(join(import.meta.dir, '..', '..', '.sail'), join(repo.dir, '.sail'), { recursive: true });
    const { code, stdout } = await runCaptured(['models'], repo.dir);
    expect(code).toBe(EXIT_OK);
    const rows = stdout
      .trimEnd()
      .split('\n')
      .slice(1)
      .map((line) => line.split(/ {2,}/));
    expect(rows.map((row) => [row[0], row[4], row[5]])).toEqual([
      ['deep', 'sota', 'S+'],
      ['frontier', 'sota', 'S+'],
      ['default', 'sota', 'S'],
      ['fast', 'workhorse', 'A'],
    ]);
  });
});

test('check without --list prints only the summary', async () => {
  expect(await runCaptured(['check'], inRepoFixture)).toEqual({
    code: EXIT_OK,
    stdout: '.sail/ checked: 3 workflows, 12 stages\n',
    stderr: '',
  });
});

test('a copy of the fixture checks from a subdirectory with no node_modules in reach', async () => {
  await withTempRepo(async (repo) => {
    copyFixture(repo.dir);
    const { code, stdout, stderr } = await runCaptured(['check', '--list'], subdirectory(repo.dir));
    expect(stderr).toBe('');
    expect(code).toBe(EXIT_OK);
    expect(stdout).toStartWith('../../.sail/ checked: 3 workflows, 12 stages\n');
    expect(stdout).toContain('  ../../.sail/workflows/ticket-to-pr/workflow.ts\n');
    expect(stdout).toContain('used by ticket-to-pr  ../../.sail/stages/tests/stage.ts\n');
    expect(stdout).not.toContain(repo.dir);
    expect(nodeModulesAbove(repo.dir)).toEqual([]);
    expect([...new Bun.Glob('**/node_modules').scanSync({ cwd: repo.dir, dot: true, onlyFiles: false })]).toEqual([]);
  });
});

test('a model alias whose harness cannot run its model is refused last, naming the alias, its model and harness', async () => {
  await withTempRepo(async (repo) => {
    withCatalog(
      repo.dir,
      '{ default: claude-sonnet-5, deep: { harness: cat, model: gpt-typo }, sol: { harness: cat, model: gpt-ok } }',
    );
    expect(await runCaptured(['check'], repo.dir)).toEqual({
      code: EXIT_REFUSED,
      stdout: '',
      stderr: '.sail/project.yaml  /models/deep gpt-typo on cat (./adapters/catalog-harness.ts): no model gpt-typo\n',
    });
  });
});

/** `sail check` in a copy of the fixture whose `deep` alias is `alias`. */
async function checkedWithDeep(alias: string) {
  return await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    const config = join(sail, 'project.yaml');
    writeFileSync(config, readFileSync(config, 'utf8').replace('deep: claude-opus-5-5', `deep: ${alias}`));
    return await runCaptured(['check'], repo.dir);
  });
}

test('check refuses an alias whose effort is outside the levels, naming its path', async () => {
  const { code, stderr } = await checkedWithDeep('{ model: claude-opus-5-5, effort: huge }');
  expect(code).toBe(EXIT_REFUSED);
  expect(stderr).toContain('/models/deep');
});

test('check accepts an alias that sets effort, rank, note and a full price', async () => {
  const alias =
    '{ model: claude-opus-5-5, effort: high, rank: S+, note: planning, price: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } }';
  const { code, stderr } = await checkedWithDeep(alias);
  expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
});

test('check refuses an integer rank, naming the grades', async () => {
  const { code, stderr } = await checkedWithDeep('{ model: claude-opus-5-5, rank: 2 }');
  expect(code).toBe(EXIT_REFUSED);
  expect(stderr).toContain('/models/deep/rank must be a grade: S+, S, A, B, C or D');
});

test('a tsc that cannot run exits 4 and says so', async () => {
  await withTempRepo(async (repo) => {
    copyFixture(repo.dir);
    const tsc = join(repo.dir, 'missing', 'tsc');
    const { code, stdout, stderr } = await runCaptured(['check'], repo.dir, { tsc });
    const [first, second] = stderr.split('\n');
    expect({ code, stdout, first, reason: second?.startsWith('tsc exited ') }).toEqual({
      code: EXIT_INTERNAL,
      stdout: '',
      first: 'sail check: could not run tsc',
      reason: true,
    });
  });
});

test('a wrongly wired binding is refused with its location relative to the working directory', async () => {
  await withTempRepo(async (repo) => {
    const at = breakBinding(copyFixture(repo.dir));
    const { code, stdout, stderr } = await runCaptured(['check'], subdirectory(repo.dir));
    expect(code).toBe(EXIT_REFUSED);
    expect(stdout).toBe('');
    expect(stderr).toStartWith(`../../.sail/workflows/ticket-to-pr/workflow.ts:${at}  TS2739  Type '`);
    expect(stderr).toEndWith('sail check: 1 type error in ../../.sail/\n');
  });
});

test('a script step calling a port its ports omit is refused naming the stage, the call and the port to add; declared, it passes', async () => {
  await withTempRepo(async (repo) => {
    copyFixture(repo.dir);
    const checked = await runCaptured(['check'], repo.dir);
    expect(checked.code).toBe(EXIT_OK);
    expect(checked.stdout).toStartWith('.sail/ checked:');
  });
  // A second repository: the process caches an imported stage.ts by path, so an edited copy needs its own.
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    const stage = join(sail, 'workflows', 'ticket-to-pr', 'stages', 'publish', 'stage.ts');
    writeFileSync(stage, readFileSync(stage, 'utf8').replace("['ticket-source', 'codehost']", "['ticket-source']"));
    const { code, stdout, stderr } = await runCaptured(['check'], repo.dir);
    expect(code).toBe(EXIT_REFUSED);
    expect(stdout).toBe('');
    expect(stderr).toBe(
      ".sail/workflows/ticket-to-pr/stages/publish/stage.ts  step open calls sail port codehost at workflows/ticket-to-pr/stages/publish/open.sh:18, and its ports don't name it: add 'codehost' to its ports\n",
    );
  });
});

test.each([
  ['a missing project.yaml', () => '', '/ is missing'],
  ['an unknown key', (text: string) => `${text}bogus: 1\n`, '/bogus is not allowed'],
  ['no name', (text: string) => text.replace(/^name: .*\n/m, ''), '/name is required'],
])('%s is refused, naming the file and the path', async (label, edit, problem) => {
  await withTempRepo(async (repo) => {
    const project = join(copyFixture(repo.dir), 'project.yaml');
    const text = edit(readFileSync(project, 'utf8'));
    if (label === 'a missing project.yaml') rmSync(project);
    else writeFileSync(project, text);
    expect(await runCaptured(['check'], repo.dir)).toEqual({
      code: EXIT_REFUSED,
      stdout: '',
      stderr: `.sail/project.yaml  [sail.project.v1]  ${problem}\n`,
    });
  });
});

test('a repository with no .sail/ is refused', async () => {
  await withTempRepo(async (repo) => {
    expect(await runCaptured(['check'], repo.dir)).toEqual({
      code: EXIT_REFUSED,
      stdout: '',
      stderr: `sail check: no .sail/ between ${repo.dir} and the git root ${repo.dir}\n`,
    });
  });
});

test('a directory outside any git repository is refused', async () => {
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'sail-no-git-')));
  try {
    expect(await runCaptured(['check'], outside)).toEqual({
      code: EXIT_REFUSED,
      stdout: '',
      stderr: `sail check: not inside a git repository: ${outside}\n`,
    });
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

// Each definition problem has its engine test (test/engine/layout, definitions, watchable), and every case here pays a
// full type-check first: these prove a problem reaches sail check with its file, relative to the working directory.
test('a stage named unlike its folder is refused, naming the file', async () => {
  await withTempRepo(async (repo) => {
    const stage = join(copyFixture(repo.dir), 'workflows', 'ticket-to-pr', 'stages', 'spec', 'stage.ts');
    writeFileSync(stage, readFileSync(stage, 'utf8').replace("agent('spec',", "agent('specs',"));
    expect(await runCaptured(['check'], subdirectory(repo.dir))).toEqual({
      code: EXIT_REFUSED,
      stdout: '',
      stderr:
        "../../.sail/workflows/ticket-to-pr/stages/spec/stage.ts  declares stage 'specs', but its folder spec/ says 'spec'\n",
    });
  });
});

test('a repository intake with no steps is refused, naming its intake.ts and that only a built-in intake runs without them', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    mkdirSync(join(sail, 'intakes', 'bare'), { recursive: true });
    writeFileSync(
      join(sail, 'intakes', 'bare', 'intake.ts'),
      "import { intake, z } from 'sail';\nexport const bare = intake('bare', { accepts: ['ticket'], output: z.object({}) });\n",
    );
    expect(await runCaptured(['check'], repo.dir)).toEqual({
      code: EXIT_REFUSED,
      stdout: '',
      stderr: ".sail/intakes/bare/intake.ts  intake 'bare' has no steps: only a built-in intake runs without them\n",
    });
  });
});

test('a watched workflow with a cap of 0, written past the types, is refused, naming its workflow.ts', async () => {
  await withTempRepo(async (repo) => {
    const workflow = join(copyFixture(repo.dir), 'workflows', 'ticket-to-pr', 'workflow.ts');
    const text = readFileSync(workflow, 'utf8');
    expect(text).toContain('maxConcurrentRuns: 2 }');
    writeFileSync(workflow, text.replace('maxConcurrentRuns: 2 }', 'maxConcurrentRuns: 0 as never }'));
    expect(await runCaptured(['check'], repo.dir)).toEqual({
      code: EXIT_REFUSED,
      stdout: '',
      stderr:
        '.sail/workflows/ticket-to-pr/workflow.ts  has maxConcurrentRuns 0, which is not a whole number of 1 or more\n',
    });
  });
});

test('a sail range the running version does not satisfy is refused, naming the file and /sail', async () => {
  await withTempRepo(async (repo) => {
    const project = join(copyFixture(repo.dir), 'project.yaml');
    writeFileSync(project, readFileSync(project, 'utf8').replace('>=0.0.0 <1', '>=1.0 <2'));
    expect(await runCaptured(['check'], repo.dir)).toEqual({
      code: EXIT_REFUSED,
      stdout: '',
      stderr: `.sail/project.yaml  /sail is '>=1.0 <2', which sail ${pkg.version} doesn't satisfy\n`,
    });
  });
});

test('a model alias naming a harness adapters.harnesses does not define is refused, naming /models/<alias>/harness and the harness', async () => {
  await withTempRepo(async (repo) => {
    const project = join(copyFixture(repo.dir), 'project.yaml');
    writeFileSync(
      project,
      readFileSync(project, 'utf8').replace('deep: claude-opus-5-5', 'deep: { harness: codex, model: gpt-5.5 }'),
    );
    expect(await runCaptured(['check'], repo.dir)).toEqual({
      code: EXIT_REFUSED,
      stdout: '',
      stderr:
        ".sail/project.yaml  /models/deep/harness names the harness 'codex', which adapters.harnesses doesn't define\n",
    });
  });
});

test('a backup naming a harness adapters.harnesses does not define is refused, naming /models/<alias>/backups/<i>/harness', async () => {
  await withTempRepo(async (repo) => {
    const project = join(copyFixture(repo.dir), 'project.yaml');
    writeFileSync(
      project,
      readFileSync(project, 'utf8').replace(
        'deep: claude-opus-5-5',
        'deep: { model: claude-opus-5-5, backups: [{ harness: nope, model: backup-model }] }',
      ),
    );
    expect(await runCaptured(['check'], repo.dir)).toEqual({
      code: EXIT_REFUSED,
      stdout: '',
      stderr:
        ".sail/project.yaml  /models/deep/backups/0/harness names the harness 'nope', which adapters.harnesses doesn't define\n",
    });
  });
});

const SPEC_STAGE_FILE = ['workflows', 'ticket-to-pr', 'stages', 'spec', 'stage.ts'];

/** A fixture whose spec stage takes `effort`, in a repository of its own: a process imports a path once. */
function specWithEffort(repo: TempRepo, effort: string): void {
  const stage = join(copyFixture(repo.dir), ...SPEC_STAGE_FILE);
  writeFileSync(stage, readFileSync(stage, 'utf8').replace("model: 'deep',", `model: 'deep', effort: ${effort},`));
}

test('check accepts a stage that sets a valid effort', async () => {
  await withTempRepo(async (repo) => {
    specWithEffort(repo, "'medium'");
    expect(await runCaptured(['check'], repo.dir)).toEqual({
      code: EXIT_OK,
      stdout: '.sail/ checked: 3 workflows, 12 stages\n',
      stderr: '',
    });
  });
});

test('check refuses a stage whose effort is none of the five levels, naming the stage and the levels', async () => {
  await withTempRepo(async (repo) => {
    specWithEffort(repo, "'huge' as never");
    const { code, stdout, stderr } = await runCaptured(['check'], repo.dir);
    expect({ code, stdout }).toEqual({ code: EXIT_REFUSED, stdout: '' });
    expect(stderr).toContain("stage 'spec' sets effort 'huge', which is not one of low, medium, high, xhigh, max");
  });
});

test('check refuses a stage that sets a systemMode with no system, naming the stage and the option', async () => {
  await withTempRepo(async (repo) => {
    const stage = join(copyFixture(repo.dir), ...SPEC_STAGE_FILE);
    writeFileSync(
      stage,
      readFileSync(stage, 'utf8').replace("model: 'deep',", "model: 'deep', systemMode: 'replace',"),
    );
    const { code, stdout, stderr } = await runCaptured(['check'], repo.dir);
    expect({ code, stdout }).toEqual({ code: EXIT_REFUSED, stdout: '' });
    expect(stderr).toContain("stage 'spec' sets systemMode 'replace' with no system");
  });
});

test('check accepts a stage that names a system file in either mode', async () => {
  await withTempRepo(async (repo) => {
    const stage = join(copyFixture(repo.dir), ...SPEC_STAGE_FILE);
    writeFileSync(
      stage,
      readFileSync(stage, 'utf8').replace(
        "model: 'deep',",
        "model: 'deep', system: './system.md', systemMode: 'replace',",
      ),
    );
    expect((await runCaptured(['check'], repo.dir)).code).toBe(EXIT_OK);
  });
});

// The editor declarations (D15): `sail check` rewrites the ones that are missing or stale, where a `tsconfig.json` shows
// the repository uses them.

const CONFIG = `name: clone
sail: ">=0.0.0 <1"
adapters:
  ticketSource: { use: fake }
  codeHost: { use: fake }
  harness: { use: fake }
  workspace: { use: fake }
`;
const DECLARATIONS = ['sail.d.ts', 'sail-intakes.d.ts'];
const WROTE_BOTH = 'sail check: wrote .sail/sail.d.ts and .sail/sail-intakes.d.ts for the editor\n';
const CHECKED_NONE = '.sail/ checked: 0 workflows, 0 stages\n';

/**
 * A fresh clone of a repository that uses the editor declarations: a `.sail/` with a config and a `tsconfig.json`, and
 * neither declaration, since git ignores them. The check never reads `tsconfig.json`, so it holds nothing here.
 */
function clone(repo: TempRepo): string {
  const sail = join(repo.dir, '.sail');
  mkdirSync(sail);
  writeFileSync(join(sail, 'project.yaml'), CONFIG);
  writeFileSync(join(sail, 'tsconfig.json'), '{}\n');
  return sail;
}

/** Each editor declaration in `sail`: what it holds, or null when it isn't there. */
const declared = (sail: string): (string | null)[] =>
  DECLARATIONS.map((name) => (existsSync(join(sail, name)) ? readFileSync(join(sail, name), 'utf8') : null));
/** What each editor declaration should hold on this machine. */
const current = (): string[] => editorDeclarations().map((declaration) => declaration.text);
const checked = (repo: TempRepo, ...args: string[]) => runCaptured(['check', ...args], repo.dir, { env: repo.env });

test('in a .sail/ with a tsconfig.json and no editor declarations, sail check writes both, says so, then prints its checked line and exits 0; with both current it writes nothing and says nothing', async () => {
  await withTempRepo(async (repo) => {
    const sail = clone(repo);
    expect(await checked(repo)).toEqual({ code: EXIT_OK, stdout: `${WROTE_BOTH}${CHECKED_NONE}`, stderr: '' });
    expect(declared(sail)).toEqual(current());
    expect(readdirSync(sail).sort()).toEqual(['project.yaml', 'sail-intakes.d.ts', 'sail.d.ts', 'tsconfig.json']);

    const stamps = DECLARATIONS.map((name) => statSync(join(sail, name)).mtimeMs);
    await Bun.sleep(20);
    expect(await checked(repo)).toEqual({ code: EXIT_OK, stdout: CHECKED_NONE, stderr: '' });
    expect(DECLARATIONS.map((name) => statSync(join(sail, name)).mtimeMs)).toEqual(stamps);
  });
});

test('with one declaration naming another path, it rewrites that one alone and names it alone', async () => {
  await withTempRepo(async (repo) => {
    const sail = clone(repo);
    await checked(repo);
    const kept = existsSync(join(sail, 'sail.d.ts')) ? statSync(join(sail, 'sail.d.ts')).mtimeMs : 0;
    writeFileSync(join(sail, 'sail-intakes.d.ts'), 'export * from "/another/machine/sail/types/intakes";\n');
    await Bun.sleep(20);
    expect(await checked(repo)).toEqual({
      code: EXIT_OK,
      stdout: `sail check: wrote .sail/sail-intakes.d.ts for the editor\n${CHECKED_NONE}`,
      stderr: '',
    });
    expect(declared(sail)).toEqual(current());
    expect(statSync(join(sail, 'sail.d.ts')).mtimeMs).toBe(kept);
  });
});

test("a stale declaration never reaches the type-check: with one that names a path that doesn't exist, the check passes and the file is current afterwards", async () => {
  await withTempRepo(async (repo) => {
    const sail = clone(repo);
    writeFileSync(join(sail, 'sail.d.ts'), 'export * from "/no/such/sail/types/index";\n');
    const { code, stdout } = await checked(repo);
    expect(declared(sail)).toEqual(current());
    expect([code, stdout]).toEqual([EXIT_OK, `${WROTE_BOTH}${CHECKED_NONE}`]);
  });
});

test('in a .sail/ with no tsconfig.json it writes nothing, and once the repository has one the same check writes both', async () => {
  await withTempRepo(async (repo) => {
    const sail = clone(repo);
    rmSync(join(sail, 'tsconfig.json'));
    expect(await checked(repo)).toEqual({ code: EXIT_OK, stdout: CHECKED_NONE, stderr: '' });
    expect(declared(sail)).toEqual([null, null]);
    writeFileSync(join(sail, 'tsconfig.json'), '{}\n');
    expect((await checked(repo)).stdout).toBe(`${WROTE_BOTH}${CHECKED_NONE}`);
    expect(declared(sail)).toEqual(current());
  });
});

test('the declarations are written once the config validates, whatever the type-check says after: with type errors it writes them and still exits 3, and with an invalid project.yaml it refuses as before and writes nothing', async () => {
  await withTempRepo(async (repo) => {
    const sail = clone(repo);
    writeFileSync(join(sail, 'broken.ts'), "export const n: number = 'not a number';\n");
    const typed = await checked(repo);
    expect(declared(sail)).toEqual(current());
    expect([typed.code, typed.stdout]).toEqual([EXIT_REFUSED, WROTE_BOTH]);
    expect(typed.stderr).toEndWith('sail check: 1 type error in .sail/\n');

    for (const name of DECLARATIONS) rmSync(join(sail, name));
    writeFileSync(join(sail, 'project.yaml'), CONFIG.replace('name: clone', 'name: Not A Slug'));
    const invalid = await checked(repo);
    expect([invalid.code, invalid.stdout]).toEqual([EXIT_REFUSED, '']);
    expect(invalid.stderr).toStartWith('.sail/project.yaml  ');
    expect(declared(sail)).toEqual([null, null]);
  });
});

test.skipIf(process.getuid?.() === 0)(
  "where the declarations can't be written, it says which on stderr and goes on: its exit code is the check's own",
  async () => {
    await withTempRepo(async (repo) => {
      const sail = clone(repo);
      chmodSync(sail, 0o555);
      try {
        const { code, stdout, stderr } = await checked(repo);
        expect(stderr).toStartWith('sail check: could not write .sail/sail.d.ts: EACCES');
        expect(stderr.split('\n')).toHaveLength(2);
        expect([code, stdout]).toEqual([EXIT_OK, CHECKED_NONE]);
        expect(readdirSync(sail).sort()).toEqual(['project.yaml', 'tsconfig.json']);
      } finally {
        chmodSync(sail, 0o755);
      }
    });
  },
);

test('with --list, the line that says what it wrote comes first, then the checked line, then the listing', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    writeFileSync(join(sail, 'tsconfig.json'), '{}\n');
    const { code, stdout } = await checked(repo, '--list');
    const lines = stdout.split('\n');
    expect(lines.slice(0, 4)).toEqual([
      WROTE_BOTH.trimEnd(),
      '.sail/ checked: 3 workflows, 12 stages',
      '',
      'workflows',
    ]);
    expect(code).toBe(EXIT_OK);
    expect(declared(sail)).toEqual(current());
  });
}, 60_000);

test('only sail check writes them: a run and a resume in a clone that lacks them leave .sail/ without them, and the check that follows writes both', async () => {
  await withTempRepo(async (repo) => {
    const sail = writeStub(repo.dir);
    writeFileSync(join(sail, 'tsconfig.json'), '{}\n');
    const ran = await runCaptured(['FAKE-1', '--until', 'spec', '-q'], repo.dir, { env: repo.env });
    expect(ran.code).toBe(2);
    expect(declared(sail)).toEqual([null, null]);
    const runId = readdirSync(join(repo.dir, '.sail-runs')).find((name) => name !== 'fake') ?? '';
    await withTempRepo(async (other) => {
      copyRun(repo.dir, other.dir);
      const resumed = await runCaptured(['resume', runId, '-q'], other.dir, { env: other.env });
      expect(resumed.code).toBe(EXIT_OK);
      expect(declared(join(other.dir, '.sail'))).toEqual([null, null]);
      const { stdout } = await runCaptured(['check'], other.dir, { env: other.env });
      expect(stdout).toBe(`${WROTE_BOTH}.sail/ checked: 1 workflow, 5 stages\n`);
      expect(declared(join(other.dir, '.sail'))).toEqual(current());
    });
  });
}, 60_000);

test('a settings.json that breaks its workflow’s schema is refused, naming the file and the key', async () => {
  await withTempRepo(async (repo) => {
    withSettings(copyFixture(repo.dir), '{"threshold":2}');
    const { code, stderr } = await runCaptured(['check'], repo.dir);
    expect(code).toBe(EXIT_REFUSED);
    expect(stderr).toStartWith(
      ".sail/workflows/ticket-to-pr/settings.json  breaks the workflow's settings schema: threshold: ",
    );
  });
});

test('check refuses a declared convention that is missing, naming the workflow file and the path, and passes once it exists', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    edit(sail, 'workflows/ticket-to-pr/workflow.ts', 'version: 1,', "version: 1, conventions: ['docs/MISSING.md'],");
    const refused = await runCaptured(['check'], repo.dir);
    expect({ code: refused.code, stderr: refused.stderr }).toEqual({
      code: EXIT_REFUSED,
      stderr:
        ".sail/workflows/ticket-to-pr/workflow.ts  workflow 'ticket-to-pr' declares convention docs/MISSING.md, which doesn't exist\n",
    });
    mkdirSync(join(repo.dir, 'docs'));
    writeFileSync(join(repo.dir, 'docs', 'MISSING.md'), 'now here\n');
    expect((await runCaptured(['check'], repo.dir)).code).toBe(EXIT_OK);
  });
});

test('check refuses a declared convention listed twice, naming it', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    edit(
      sail,
      'workflows/ticket-to-pr/workflow.ts',
      'version: 1,',
      "version: 1, conventions: ['docs/STYLE.md', 'docs/STYLE.md'],",
    );
    const { code, stderr } = await runCaptured(['check'], repo.dir);
    expect(code).toBe(EXIT_REFUSED);
    expect(stderr).toContain("names 'docs/STYLE.md' twice");
  });
});

test('a valid settings.json passes check', async () => {
  await withTempRepo(async (repo) => {
    withSettings(copyFixture(repo.dir));
    expect((await runCaptured(['check'], repo.dir)).code).toBe(EXIT_OK);
  });
});

test('check refuses a stage whose memory is no lowercase name, naming the stage and the value', async () => {
  await withTempRepo(async (repo) => {
    const stage = join(copyFixture(repo.dir), ...SPEC_STAGE_FILE);
    writeFileSync(stage, readFileSync(stage, 'utf8').replace("model: 'deep',", "model: 'deep', memory: '../x',"));
    const { code, stdout, stderr } = await runCaptured(['check'], repo.dir);
    expect({ code, stdout }).toEqual({ code: EXIT_REFUSED, stdout: '' });
    expect(stderr).toContain("stage 'spec' sets memory '../x'");
  });
});

test('a repository with a workflow package checks ok', async () => {
  await withTempRepo(async (repo) => {
    copyPackageRepo(repo.dir);
    const { code, stderr, stdout } = await runCaptured(['check'], repo.dir);
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });
    expect(stdout).toStartWith('.sail/ checked: 1 workflow');
  });
});

test('a package export misused in .sail/ is a located type error', async () => {
  await withTempRepo(async (repo) => {
    const { sail } = copyPackageRepo(repo.dir);
    const workflow = join(sail, 'workflows', 'packaged', 'workflow.ts');
    writeFileSync(workflow, readFileSync(workflow, 'utf8').replace('greeted.output.text', 'greeted.output.nope'));
    const { code, stderr } = await runCaptured(['check'], repo.dir);
    expect(code).toBe(EXIT_REFUSED);
    expect(stderr).toContain('.sail/workflows/packaged/workflow.ts:');
    expect(stderr).toContain('TS2339');
  });
});

test('a workflowPackage path that is no directory refuses the check, naming the path', async () => {
  await withTempRepo(async (repo) => {
    const { sail } = copyPackageRepo(repo.dir);
    const project = join(sail, 'project.yaml');
    writeFileSync(project, readFileSync(project, 'utf8').replace('../workflow-package', '../no-such-package'));
    const { code, stderr } = await runCaptured(['check'], repo.dir);
    expect(code).toBe(EXIT_REFUSED);
    expect(stderr).toStartWith('sail check: workflowPackage: ');
    expect(stderr).toContain(join(dirname(repo.dir), 'no-such-package'));
  });
});

test('another workflowPackage version refuses the check, naming both versions and the path', async () => {
  await withTempRepo(async (repo) => {
    const { sail, packageDir } = copyPackageRepo(repo.dir);
    const project = join(sail, 'project.yaml');
    writeFileSync(project, readFileSync(project, 'utf8').replace('version: 1.0.0', 'version: 2.0.0'));
    const { code, stderr } = await runCaptured(['check'], repo.dir);
    expect(code).toBe(EXIT_REFUSED);
    expect(stderr).toContain('2.0.0');
    expect(stderr).toContain('1.0.0');
    expect(stderr).toContain(packageDir);
  });
});

test("check refuses what a start refuses: a workflow reaching its own stage and the package's stage of one name", async () => {
  await withTempRepo(async (repo) => {
    const { sail } = copyPackageRepo(repo.dir);
    const own = join(sail, 'workflows', 'packaged', 'stages', 'hello');
    mkdirSync(own, { recursive: true });
    writeFileSync(
      join(own, 'stage.ts'),
      "import { script, z } from 'sail';\nexport const hello = script('hello', { run: './run.sh', output: z.object({}), exitCodes: { passed: [0], failed: [1] } });\n",
    );
    writeFileSync(join(own, 'run.sh'), '#!/bin/sh\necho {}\n', { mode: 0o755 });
    const workflow = join(sail, 'workflows', 'packaged', 'workflow.ts');
    writeFileSync(
      workflow,
      `import { hello as own } from './stages/hello/stage';\n${readFileSync(workflow, 'utf8')}\nvoid own;\n`,
    );
    const { code, stderr } = await runCaptured(['check'], repo.dir);
    expect(code).toBe(EXIT_REFUSED);
    expect(stderr).toContain("reaches two stages named 'hello'");
  });
});

test('check refuses a .sail/ file importing a file private to a workflow of the package', async () => {
  await withTempRepo(async (repo) => {
    const { sail, name, packageDir } = copyPackageRepo(repo.dir);
    const priv = join(packageDir, 'workflows', 'other', 'helper.ts');
    mkdirSync(dirname(priv), { recursive: true });
    writeFileSync(priv, 'export const x = 1;\n');
    const workflow = join(sail, 'workflows', 'packaged', 'workflow.ts');
    writeFileSync(workflow, `import '${name}/workflows/other/helper.ts';\n${readFileSync(workflow, 'utf8')}`);
    const { code, stderr } = await runCaptured(['check'], repo.dir);
    expect(code).toBe(EXIT_REFUSED);
    expect(stderr).toContain('imports workflows/other/helper.ts, which is private to workflow other');
  });
});

test("check --list lists the package's stage a workflow reaches", async () => {
  await withTempRepo(async (repo) => {
    copyPackageRepo(repo.dir);
    const { code, stdout } = await runCaptured(['check', '--list'], repo.dir);
    expect(code).toBe(EXIT_OK);
    expect(stdout).toMatch(/shared\n\s+hello\s+script/);
  });
});

/** `sail check` in a copy of the fixture whose fake harness is `harness`, with a second fake harness holding `backup`. */
async function checkedWithBackup(harness: string, unavailable: string) {
  return await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    const project = join(sail, 'project.yaml');
    const second = `{ use: fake, account: second, script: ./fake/second.json, unavailable: { backup-model: ${unavailable} } }`;
    writeFileSync(
      project,
      readFileSync(project, 'utf8')
        .replace('  harness: { use: fake }\n', `  harness: ${harness}\n  harnesses: { second: ${second} }\n`)
        .replace(
          'models: { default: claude-sonnet-5, deep: claude-opus-5-5 }',
          'models: { default: { model: claude-sonnet-5, backups: [{ harness: second, model: backup-model }] }, deep: claude-opus-5-5 }',
        ),
    );
    return await runCaptured(['check'], repo.dir);
  });
}

test('a backup that only lacks a login is a warning on stderr, and the check exits 0 with its checked line', async () => {
  const { code, stdout, stderr } = await checkedWithBackup('{ use: fake }', 'credential');
  expect({ code, checked: stdout.includes('checked:'), stderr }).toEqual({
    code: EXIT_OK,
    checked: true,
    stderr:
      'warning: .sail/project.yaml  /models/default/backups/0 backup-model on second (fake): no login for backup-model: run sail login fake: a call that reaches this backup skips it\n',
  });
});

test('a backup whose model is unknown is still refused, with no warning line', async () => {
  const { code, stderr } = await checkedWithBackup('{ use: fake }', 'model');
  expect({ code, stderr }).toEqual({
    code: EXIT_REFUSED,
    stderr: '.sail/project.yaml  /models/default/backups/0 backup-model on second (fake): no model backup-model\n',
  });
});

test('a first model that lacks a login is refused', async () => {
  const { code, stderr } = await checkedWithBackup(
    '{ use: fake, unavailable: { claude-sonnet-5: credential } }',
    'model',
  );
  expect(code).toBe(EXIT_REFUSED);
  expect(stderr).toContain('/models/default claude-sonnet-5 on fake: no login for claude-sonnet-5');
});
