import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pkg from '../../package.json' with { type: 'json' };
import { aliasOf, readConfig, settingsOf, targetsOf } from '../../src/engine/config';

const FIXTURE_SAIL = join(import.meta.dir, '..', 'fixtures', 'repo', '.sail');

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A temp `.sail/`, holding `project` as its `project.yaml` unless it is undefined. */
function sailDir(project?: string): string {
  const root = mkdtempSync(join(tmpdir(), 'sail-config-'));
  dirs.push(root);
  const dir = join(root, '.sail');
  mkdirSync(dir);
  if (project !== undefined) writeFileSync(join(dir, 'project.yaml'), project);
  return dir;
}

const ADAPTERS = `adapters:
  ticketSource: { use: linear, team: ADW }
  codeHost: { use: github }
  harness: { use: ./adapters/echo-harness.ts }
  workspace: { use: git-worktree }
`;

test("the fixture's project.yaml reads into a typed config", () => {
  const fake = { use: 'fake' };
  expect(readConfig(FIXTURE_SAIL)).toEqual({
    name: 'fixture',
    sail: '>=0.0.0 <1',
    label: 'sail',
    defaultWorkflow: 'ticket-to-pr',
    adapters: {
      ticketSource: { use: 'fake', seed: './fake/tickets.json' },
      codeHost: { use: 'fake', seed: './fake/prs.json' },
      harness: fake,
      workspace: fake,
    },
    models: { default: 'claude-sonnet-5', deep: 'claude-opus-5-5' },
    budgets: { run: { maxUsd: 25, maxMinutes: 90 } },
  });
});

test('adapters.jev may be left out, and when given keeps its options', () => {
  const without = readConfig(sailDir(`name: bare\nsail: ">=0.0.0"\n${ADAPTERS}`));
  if ('issues' in without) throw new Error(`unexpected issues: ${JSON.stringify(without.issues)}`);
  expect(without.adapters.jev).toBeUndefined();
  const withJev = readConfig(
    sailDir(`name: bare\nsail: ">=0.0.0"\n${ADAPTERS}  jev: { use: typesafe, model: jev-x }\n`),
  );
  if ('issues' in withJev) throw new Error(`unexpected issues: ${JSON.stringify(withJev.issues)}`);
  expect(withJev.adapters.jev).toEqual({ use: 'typesafe', model: 'jev-x' });
});

test('adapters.jev without use is an issue at /adapters/jev/use', () => {
  const config = readConfig(sailDir(`name: bare\nsail: ">=0.0.0"\n${ADAPTERS}  jev: { model: jev-x }\n`));
  expect(config).toEqual({
    issues: [expect.objectContaining({ path: '/adapters/jev/use', message: 'is required' })],
  });
});

test('models and budgets default to empty, and an adapter keeps its own options', () => {
  const config = readConfig(sailDir(`name: bare\nsail: ">=0.0.0"\n${ADAPTERS}`));
  if ('issues' in config) throw new Error(`unexpected issues: ${JSON.stringify(config.issues)}`);
  expect(config.models).toEqual({});
  expect(config.budgets).toEqual({});
  expect(config.label).toBeUndefined();
  expect(config.defaultWorkflow).toBeUndefined();
  expect(config.adapters.ticketSource).toEqual({ use: 'linear', team: 'ADW' });
  expect(config.adapters.harness.use).toBe('./adapters/echo-harness.ts');
});

test('a missing project.yaml is an issue at /', () => {
  expect(readConfig(sailDir())).toEqual({ issues: [{ schema: 'sail.project.v1', path: '/', message: 'is missing' }] });
});

test('a project.yaml missing a port is an issue naming it', () => {
  const config = readConfig(sailDir(`name: bare\nsail: ">=0.0.0"\n${ADAPTERS.replace(/ {2}harness:.*\n/, '')}`));
  expect(config).toEqual({ issues: [expect.objectContaining({ path: '/adapters/harness', message: 'is required' })] });
});

test('a project.yaml that does not parse is an issue at /', () => {
  const config = readConfig(sailDir('name: [unclosed\n'));
  expect(config).toEqual({ issues: [expect.objectContaining({ path: '/' })] });
});

const bare = (range: string) => `name: bare\nsail: ${JSON.stringify(range)}\n${ADAPTERS}`;

/** What reading a config whose `sail` is `range` makes of it, for a sail at `version`: 'accepted', or its issues. */
function verdict(range: string, version = '1.5.0'): unknown {
  const config = readConfig(sailDir(bare(range)), version);
  return 'issues' in config ? config.issues : 'accepted';
}

test('a range the running sail does not satisfy is one issue at /sail, naming the range and the version', () => {
  const issue = (version: string) => [
    { path: '/sail', message: `is '>=1.0 <2', which sail ${version} doesn't satisfy` },
  ];
  expect(verdict('>=1.0 <2', '0.0.0')).toEqual(issue('0.0.0'));
  const config = readConfig(sailDir(bare('>=1.0 <2')));
  expect(config).toEqual({ issues: issue(pkg.version) });
});

test.each([
  'latest',
  '>=abc',
  'not a range',
  '1.2.3.4',
  '>=5.0.0 0.x',
  '>=1.0.0 =1.x',
  '1.x 2.x',
  '>x',
  '<*',
  '^x',
  '~*',
  '>=18446744073709551616.0.0',
  '>=1000000000000000.0.0',
  '1.x.3',
  '2.*.3 - 2',
])('%s is one issue at /sail saying it is not a version range', (range) => {
  expect(verdict(range)).toEqual([{ path: '/sail', message: `is '${range}', which is not a version range` }]);
});

test('a version first in its set, a wildcard under >= or <=, and a 15-digit number are ranges, and the version decides', () => {
  const ranges = ['1.x >=1.0.0', '=1.5.0 >=1.0.0', '>=x', '<=*', '>=999999999999999.0.0', '1.x - 2', '1.5.x - 3.x'];
  expect(Object.fromEntries(ranges.map((range) => [range, verdict(range)]))).toEqual({
    '1.x >=1.0.0': 'accepted',
    '=1.5.0 >=1.0.0': 'accepted',
    '>=x': 'accepted',
    '<=*': 'accepted',
    '>=999999999999999.0.0': [
      { path: '/sail', message: "is '>=999999999999999.0.0', which sail 1.5.0 doesn't satisfy" },
    ],
    '1.x - 2': 'accepted',
    '1.5.x - 3.x': 'accepted',
  });
  expect(verdict('1.x >=1.0.0', '2.0.0')).toEqual([
    { path: '/sail', message: "is '1.x >=1.0.0', which sail 2.0.0 doesn't satisfy" },
  ]);
});

test('the grammar accepts caret, tilde, x-ranges, wildcards, equals, unions and hyphen ranges, and the version still decides', () => {
  const ranges = ['^1', '~1.5', '1.x', '*', '=1.5.0', '>=1.0 <2 || >=3', '1.0.0 - 2.0.0', '^2'];
  expect(Object.fromEntries(ranges.map((range) => [range, verdict(range)]))).toEqual({
    '^1': 'accepted',
    '~1.5': 'accepted',
    '1.x': 'accepted',
    '*': 'accepted',
    '=1.5.0': 'accepted',
    '>=1.0 <2 || >=3': 'accepted',
    '1.0.0 - 2.0.0': 'accepted',
    '^2': [{ path: '/sail', message: "is '^2', which sail 1.5.0 doesn't satisfy" }],
  });
});

test('a project.yaml that breaks the schema returns the schema issues alone, and the range is checked once the schema holds', () => {
  const broken = bare('latest').replace(/ {2}harness:.*\n/, '');
  expect(readConfig(sailDir(broken), '1.5.0')).toEqual({
    issues: [expect.objectContaining({ path: '/adapters/harness', message: 'is required' })],
  });
  expect(verdict('latest')).toEqual([{ path: '/sail', message: "is 'latest', which is not a version range" }]);
});

test('conventions reads as the list project.yaml gives, empty included, and is left out when project.yaml has none', () => {
  /** The config's conventions, or the paths of its issues. */
  const read = (extra: string): unknown => {
    const config = readConfig(sailDir(`name: bare\nsail: ">=0.0.0"\n${ADAPTERS}${extra}`));
    return 'issues' in config ? config.issues.map((issue) => issue.path) : config.conventions;
  };
  expect(read('conventions: [docs/STYLE.md, AGENTS.md]\n')).toEqual(['docs/STYLE.md', 'AGENTS.md']);
  expect(read('conventions: []\n')).toEqual([]);
  expect(read('')).toBeUndefined();
  expect(read('conventions: [AGENTS.md, AGENTS.md]\n')).toEqual(['/conventions']);
});

test("branchPrefix reads as given, and one git can't start a branch with is an issue at /branchPrefix: a leading '-' or '/', '..', a segment starting with '.' or ending in '.lock' (review #1.9)", () => {
  const withPrefix = (prefix: string) =>
    readConfig(sailDir(`name: bare\nsail: ">=0.0.0"\nbranchPrefix: "${prefix}"\n${ADAPTERS}`));
  const read = ['feature/sail-', 'a.b/x.locked/'].map((prefix) => {
    const config = withPrefix(prefix);
    return 'issues' in config ? config.issues : config.branchPrefix;
  });
  const paths = ['-x/', 'a/../b/', '/a', '.x/', 'x.lock/', 'x/.y/', 'a/.'].map((prefix) => {
    const config = withPrefix(prefix);
    return 'issues' in config ? config.issues.map((issue) => issue.path) : config.branchPrefix;
  });
  expect({ read, paths }).toEqual({
    read: ['feature/sail-', 'a.b/x.locked/'],
    paths: Array.from({ length: 7 }, () => ['/branchPrefix']),
  });
});

const HARNESSES = `adapters:
  ticketSource: { use: linear, team: ADW }
  codeHost: { use: github }
  harness: { use: fake }
  workspace: { use: git-worktree }
  harnesses:
    second: { use: fake }
`;

test('a config with adapters.harnesses and an object alias reads, and aliasOf gives its model and harness', () => {
  const models = 'models:\n  default: claude-sonnet-5\n  deep: { harness: second, model: claude-opus-5-5 }\n';
  const config = readConfig(sailDir(`name: bare\nsail: ">=0.0.0"\n${HARNESSES}${models}`));
  if ('issues' in config) throw new Error(`unexpected issues: ${JSON.stringify(config.issues)}`);
  expect(config.adapters.harnesses).toEqual({ second: { use: 'fake' } });
  expect(aliasOf(config, 'deep')).toEqual({ model: 'claude-opus-5-5', harness: 'second' });
  expect(aliasOf(config, 'default')).toEqual({ model: 'claude-sonnet-5' });
  expect(aliasOf(config, 'missing')).toBeUndefined();
});

test('an alias naming a harness adapters.harnesses does not define is one issue at /models/<alias>/harness naming it', () => {
  const models = 'models:\n  default: claude-sonnet-5\n  deep: { harness: codex, model: gpt-5.5 }\n';
  const config = readConfig(sailDir(`name: bare\nsail: ">=0.0.0"\n${ADAPTERS}${models}`));
  expect(config).toEqual({
    issues: [
      { path: '/models/deep/harness', message: "names the harness 'codex', which adapters.harnesses doesn't define" },
    ],
  });
});

test('a config with only string models reads with no harnesses', () => {
  const config = readConfig(sailDir(`name: bare\nsail: ">=0.0.0"\n${ADAPTERS}models: { default: claude-sonnet-5 }\n`));
  if ('issues' in config) throw new Error(`unexpected issues: ${JSON.stringify(config.issues)}`);
  expect(config.adapters.harnesses).toBeUndefined();
  expect(aliasOf(config, 'default')).toEqual({ model: 'claude-sonnet-5' });
});

const withModels = (models: string, adapters = HARNESSES) =>
  sailDir(`name: bare\nsail: ">=0.0.0"\n${adapters}${models}`);

test('an alias with backups reads, and targetsOf gives the first model then each backup in order', () => {
  const models = `models:\n  default: { model: m1, backups: [m2, { harness: second, model: m3 }] }\n`;
  const config = readConfig(withModels(models));
  if ('issues' in config) throw new Error(`unexpected issues: ${JSON.stringify(config.issues)}`);
  expect(targetsOf(config, 'default')).toEqual([{ model: 'm1' }, { model: 'm2' }, { model: 'm3', harness: 'second' }]);
  expect(aliasOf(config, 'default')).toEqual({ model: 'm1' });
  expect(targetsOf(config, 'missing')).toBeUndefined();
});

test('a string alias and a { harness, model } alias have one target', () => {
  const models = 'models:\n  default: m1\n  deep: { harness: second, model: m2 }\n';
  const config = readConfig(withModels(models));
  if ('issues' in config) throw new Error(`unexpected issues: ${JSON.stringify(config.issues)}`);
  expect(targetsOf(config, 'default')).toEqual([{ model: 'm1' }]);
  expect(targetsOf(config, 'deep')).toEqual([{ model: 'm2', harness: 'second' }]);
});

test('a backup naming a harness adapters.harnesses does not define is an issue at /models/<alias>/backups/<i>/harness', () => {
  const models = `models:\n  default: { model: m1, backups: [m2, { harness: nope, model: m3 }] }\n`;
  expect(readConfig(withModels(models))).toEqual({
    issues: [
      {
        path: '/models/default/backups/1/harness',
        message: "names the harness 'nope', which adapters.harnesses doesn't define",
      },
    ],
  });
});

test('the schema refuses an empty backups, a backup with no model and a backup with backups of its own', () => {
  const bad = [
    'models:\n  default: { model: m1, backups: [] }\n',
    'models:\n  default: { model: m1, backups: [{ harness: second }] }\n',
    'models:\n  default: { model: m1, backups: [{ harness: second, model: m2, backups: [m3] }] }\n',
  ];
  for (const models of bad) {
    const config = readConfig(withModels(models));
    expect('issues' in config).toBe(true);
  }
});

const ALL_FOUR =
  'models:\n  deep: { model: m1, effort: high, rank: S, note: planning, price: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } }\n';

test('an alias that sets effort, price, rank and note reads them back, and settingsOf gives them', () => {
  const config = readConfig(withModels(ALL_FOUR));
  if ('issues' in config) throw new Error(JSON.stringify(config.issues));
  const expected = {
    effort: 'high' as const,
    rank: 'S' as const,
    note: 'planning',
    price: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
  };
  expect(config.models.deep).toEqual({ model: 'm1', ...expected });
  expect(settingsOf(config, 'deep')).toEqual(expected);
});

test('settingsOf is empty for a string alias, an object alias that sets none and a missing alias', () => {
  const config = readConfig(withModels('models:\n  a: m1\n  b: { model: m2, backups: [m3] }\n'));
  if ('issues' in config) throw new Error(JSON.stringify(config.issues));
  expect(settingsOf(config, 'a')).toEqual({});
  expect(settingsOf(config, 'b')).toEqual({});
  expect(settingsOf(config, 'nope')).toEqual({});
});

test('each bad alias setting is an issue under /models/<alias>', () => {
  const price = (body: string) => `{ model: m1, price: { ${body} } }`;
  const all = 'input: 1, output: 1, cacheRead: 1, cacheWrite: 1';
  const bad: Record<string, string> = {
    'effort outside the levels': '{ model: m1, effort: huge }',
    'price missing a rate': price('input: 1, output: 1, cacheRead: 1'),
    'a negative rate': price('input: -1, output: 1, cacheRead: 1, cacheWrite: 1'),
    'an extra price key': price(`${all}, extra: 1`),
    'rank 2': '{ model: m1, rank: 2 }',
    'rank s': '{ model: m1, rank: s }',
    'an empty note': '{ model: m1, note: "" }',
    'an unknown key': '{ model: m1, speed: 3 }',
  };
  for (const [what, alias] of Object.entries(bad)) {
    const config = readConfig(withModels(`models:\n  deep: ${alias}\n`));
    if (!('issues' in config)) throw new Error(`${what} was accepted`);
    expect(config.issues.some((i) => i.path.startsWith('/models/deep'))).toBe(true);
  }
});

test('workflowPackage is read as written', () => {
  const dir = sailDir(`name: x\nsail: '>=0.0.0'\n${ADAPTERS}workflowPackage: { path: ../pkg, version: 1.0.0 }\n`);
  const config = readConfig(dir);
  expect('issues' in config).toBe(false);
  expect((config as { workflowPackage?: unknown }).workflowPackage).toEqual({ path: '../pkg', version: '1.0.0' });
});

test('workflowPackage without a version is an issue at /workflowPackage/version', () => {
  const dir = sailDir(`name: x\nsail: '>=0.0.0'\n${ADAPTERS}workflowPackage: { path: ../pkg }\n`);
  const config = readConfig(dir);
  expect('issues' in config && config.issues.map((i) => i.path)).toContain('/workflowPackage/version');
});

test('workflowPackage with an unknown property is an issue', () => {
  const dir = sailDir(
    `name: x\nsail: '>=0.0.0'\n${ADAPTERS}workflowPackage: { path: ../pkg, version: 1.0.0, extra: 1 }\n`,
  );
  expect('issues' in readConfig(dir)).toBe(true);
});

test('credentials is read as written, and left out when project.yaml has none', () => {
  const dir = sailDir(
    `name: x\nsail: '>=0.0.0'\n${ADAPTERS}credentials:\n  LINEAR_API_KEY: { keychain: linear-api-key-web }\n`,
  );
  const config = readConfig(dir);
  if ('issues' in config) throw new Error(JSON.stringify(config.issues));
  expect(config.credentials).toEqual({ LINEAR_API_KEY: { keychain: 'linear-api-key-web' } });
  const none = readConfig(sailDir(`name: x\nsail: '>=0.0.0'\n${ADAPTERS}`));
  expect('issues' in none ? none.issues : none.credentials).toBeUndefined();
});

test('the schema refuses a credential with no keychain item, an empty one, another source and a lower-case name', () => {
  const issuesOf = (credentials: string) => {
    const config = readConfig(sailDir(`name: x\nsail: '>=0.0.0'\n${ADAPTERS}credentials:\n${credentials}\n`));
    return 'issues' in config ? config.issues.length : 0;
  };
  expect(issuesOf('  LINEAR_API_KEY: {}')).toBeGreaterThan(0);
  expect(issuesOf("  LINEAR_API_KEY: { keychain: '' }")).toBeGreaterThan(0);
  expect(issuesOf('  LINEAR_API_KEY: { command: [gh, auth, token] }')).toBeGreaterThan(0);
  expect(issuesOf('  linear_api_key: { keychain: linear-api-key-web }')).toBeGreaterThan(0);
});
