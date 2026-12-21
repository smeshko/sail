// The adapter registry: the config's four adapter entries become four adapters, a built-in found by name among the
// definitions it is handed or the repository's own module imported by path. Anything it can't resolve, create or
// recognise as its port is an issue at /adapters/<port>, the credentials come before anything is created, and each
// entry records the versions its adapter declares (DECISIONS D6, D9 to D12).
//
// Each test has a repository of its own: a module's path is its own, because Bun caches a failed import per path.
import { afterEach, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BUILTINS } from '../../src/adapters/index';
import {
  checkModelAliases,
  portVariables,
  providerRelay,
  type ResolvedAdapters,
  resolveAdapters,
} from '../../src/engine/adapters';
import { type AdapterConfig, PORTS, type Port, type ProjectConfig, readConfig } from '../../src/engine/config';
import type { CredentialLookup } from '../../src/engine/credentials';
import { runsDir } from '../../src/engine/run-dir';
import { type AdapterEntry, type RunHeader, validateRunHeader } from '../../src/engine/run-header';
import type { SchemaIssue } from '../../src/engine/schemas';
import type { ProviderEvent } from '../../src/events/types';
import type { Builtins, Env } from '../../src/ports/adapter';
import { stubAdapter } from '../helpers/adapters';
import { timed } from '../helpers/ports';

const GOLDEN = join(import.meta.dir, '..', 'fixtures', 'runs', 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N', 'run.json');
const FAKE: AdapterEntry = { use: 'fake', origin: 'builtin' };

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A repository root and its `.sail/`, by real path. */
function repo(): { root: string; sailDir: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sail-adapters-')));
  roots.push(root);
  const sailDir = join(root, '.sail');
  mkdirSync(sailDir);
  return { root, sailDir };
}

/** Writes `source` to `path` under `dir`, making its folder. */
function write(dir: string, path: string, source: string): void {
  const file = join(dir, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, source);
}

/** A config naming `use` for each port in `adapters`, and the fake for the rest. */
function configOf(adapters: Partial<Record<Port, AdapterConfig>>): ProjectConfig {
  const fake = { use: 'fake' };
  return {
    name: 'test',
    sail: '>=0.0.0',
    adapters: { ticketSource: fake, codeHost: fake, harness: fake, workspace: fake, ...adapters },
    models: {},
    budgets: {},
  };
}

interface Extras {
  builtins?: Builtins;
  env?: Env;
  emit?: (event: never) => void;
}

/** Resolves `adapters` from `sailDir`, the fake built in beside any `builtins` a test adds. */
function resolve(sailDir: string, adapters: Partial<Record<Port, AdapterConfig>>, extras: Extras = {}) {
  const { builtins = {}, env = {}, emit } = extras;
  return resolveAdapters({
    sailDir,
    config: configOf(adapters),
    builtins: { ...BUILTINS, ...builtins },
    env,
    ...(emit === undefined ? {} : { emit: emit as never }),
  });
}

/** Built-in definitions for `port`, which a test hands the registry as the built-in `name`. */
function builtin(name: string, port: Port, definition: object): Builtins {
  return { [name]: { [port]: definition } } as unknown as Builtins;
}

/** The adapter for `port` as a definition's `create` returns it, counting each creation in `made`. */
function counting(port: Port, made: string[], label = port): object {
  return {
    create: () => {
      made.push(label);
      return stubAdapter(port);
    },
  };
}

const issue = (port: Port, message: string): { issues: SchemaIssue[] } => ({
  issues: [{ path: `/adapters/${port}`, message } as SchemaIssue],
});

const resolvedOrThrow = <P extends Port>(
  result: ResolvedAdapters<P> | { issues: SchemaIssue[] },
): ResolvedAdapters<P> => {
  if ('issues' in result) throw new Error(JSON.stringify(result.issues));
  return result;
};

/** A harness module's source: a harness named echo, with the `extra` members. */
const HARNESS_CAPABILITIES = '{ structuredOutput: true, permissions: true, usage: true, abort: true, budgets: [] }';
const harnessModule = (extra = '') =>
  `export default { create() { return { name: 'echo', capabilities: () => (${HARNESS_CAPABILITIES}), run: async () => ({}) }; }, ${extra} };`;

for (const [port, use, expected] of [
  ['codeHost', 'github', ['SAIL_GITHUB_TOKEN', 'GITHUB_TOKEN']],
  ['ticketSource', 'linear', ['LINEAR_API_KEY']],
  ['jev', 'typesafe', ['TYPESAFE_API_KEY']],
  ['codeHost', 'fake', []],
] as const) {
  test(`portVariables gives ${use} ${port} names`, async () => {
    const { sailDir } = repo();
    expect(
      await portVariables({ sailDir, config: configOf({ [port]: { use } }), builtins: BUILTINS, env: {} }, port),
    ).toEqual([...expected]);
  });
}

test('portVariables gives unconfigured jev no names, as the config may leave it out', async () => {
  expect(
    await portVariables({ sailDir: repo().sailDir, config: configOf({}), builtins: BUILTINS, env: {} }, 'jev'),
  ).toEqual([]);
});

test('portVariables reports a module whose requires throws without creating it', async () => {
  const { sailDir } = repo();
  write(
    sailDir,
    'broken.ts',
    `export default { requires() { throw new Error('broken requirement'); }, create() { throw new Error('must not create'); } };`,
  );
  expect(
    await portVariables(
      { sailDir, config: configOf({ jev: { use: './broken.ts' } }), builtins: BUILTINS, env: {} },
      'jev',
    ),
  ).toEqual({ problem: "jev: ./broken.ts's requires() failed: broken requirement" });
});

test('portVariables reports a missing adapter', async () => {
  expect(
    await portVariables(
      { sailDir: repo().sailDir, config: configOf({ jev: { use: 'absent' } }), builtins: BUILTINS, env: {} },
      'jev',
    ),
  ).toEqual({ problem: "jev: no built-in adapter 'absent' fills jev: the built-ins that do are fake, typesafe" });
});

for (const value of ['undefined', "['']", '[[]]']) {
  test(`portVariables refuses malformed requires ${value}`, async () => {
    const { sailDir } = repo();
    write(sailDir, 'bad.ts', `export default { requires: () => ${value}, create() {} };`);
    expect(
      await portVariables(
        { sailDir, config: configOf({ jev: { use: './bad.ts' } }), builtins: BUILTINS, env: {} },
        'jev',
      ),
    ).toEqual({ problem: "jev: ./bad.ts's requires() must return environment variable names" });
  });
}

test('portVariables flattens and deduplicates names without creating the adapter', async () => {
  const { sailDir } = repo();
  write(
    sailDir,
    'names.ts',
    `export default { requires: () => ['A', ['B', 'A'], 'C'], create() { throw new Error('must not create'); } };`,
  );
  expect(
    await portVariables(
      { sailDir, config: configOf({ jev: { use: './names.ts' } }), builtins: BUILTINS, env: {} },
      'jev',
    ),
  ).toEqual(['A', 'B', 'C']);
});

// TASK-004

test('all four ports on the fake resolve to four adapters named fake, and four builtin entries', async () => {
  const { sailDir } = repo();
  const resolved = resolvedOrThrow(await resolve(sailDir, {}));
  expect(PORTS.map((port) => resolved.ports[port]?.name)).toEqual(['fake', 'fake', 'fake', 'fake']);
  expect(resolved.entries).toEqual({ ticketSource: FAKE, codeHost: FAKE, harness: FAKE, workspace: FAKE });
});

test('asking for jev with no adapters.jev entry is one issue at /adapters/jev, and nothing else is resolved', async () => {
  const { sailDir } = repo();
  const result = await resolveAdapters({
    sailDir,
    config: configOf({}),
    builtins: BUILTINS,
    env: {},
    ports: ['jev'],
  });
  expect(result).toEqual(issue('jev', 'is not set: name the adapter that fills jev, such as { use: typesafe }'));
});

test('asking for jev with { use: fake } resolves it alone, and the default four ports leave it out', async () => {
  const { sailDir } = repo();
  const asked = resolvedOrThrow(
    await resolveAdapters({
      sailDir,
      config: configOf({ jev: { use: 'fake' } }),
      builtins: BUILTINS,
      env: {},
      ports: ['jev'],
    }),
  );
  expect(Object.keys(asked.ports)).toEqual(['jev']);
  expect(asked.entries).toEqual({ jev: FAKE });
  const all = resolvedOrThrow(await resolve(sailDir, { jev: { use: 'fake' } }));
  expect(Object.keys(all.ports).sort()).toEqual(['codeHost', 'harness', 'ticketSource', 'workspace']);
});

test("a module harness gets its entry's options and a context, and its entry names the module as its origin", async () => {
  const { root, sailDir } = repo();
  write(
    sailDir,
    'adapters/echo.ts',
    `export default { create(options, context) {
      globalThis.__seenByEcho = { options, context };
      return { name: 'echo', capabilities: () => (${HARNESS_CAPABILITIES}), run: async () => ({}) };
    } };`,
  );
  const env = { SAIL_TEST: '1' };
  const emitted: unknown[] = [];
  const emit = (event: unknown) => emitted.push(event);
  const resolved = resolvedOrThrow(
    await resolve(sailDir, { harness: { use: './adapters/echo.ts', greeting: 'hi' } }, { env, emit }),
  );
  expect(resolved.ports.harness?.name).toBe('echo');
  expect(resolved.entries.harness).toEqual({ use: './adapters/echo.ts', origin: 'repo:.sail/adapters/echo.ts' });
  const seen = (globalThis as unknown as { __seenByEcho: { options: unknown; context: Record<string, unknown> } })
    .__seenByEcho;
  expect(seen.options).toEqual({ greeting: 'hi' });
  expect(seen.context).toEqual({
    root,
    sailDir,
    runsDir: runsDir(sailDir),
    env,
    emit: expect.any(Function),
    refreshCredential: expect.any(Function),
  });
  expect(seen.context.env).toBe(env);
  // What the adapter emits reaches the emit the registry was given.
  const leased = { type: 'workspace:leased', remote: 'fake://codehost/fixture', branch: 'sail/FAKE-1' };
  (seen.context.emit as (event: unknown) => void)(leased);
  expect(emitted).toEqual([leased]);
});

test('a module whose create is async is awaited, and a module that imports sail loads', async () => {
  const { sailDir } = repo();
  write(
    sailDir,
    'adapters/later.ts',
    `import { z } from 'sail';
    export default { async create() {
      await Promise.resolve();
      return { name: z.string().parse('later'), capabilities: () => (${HARNESS_CAPABILITIES}), run: async () => ({}) };
    } };`,
  );
  const resolved = resolvedOrThrow(await resolve(sailDir, { harness: { use: './adapters/later.ts' } }));
  expect(resolved.ports.harness?.name).toBe('later');
});

test("a module outside .sail/ but inside the repository records its origin from the repository's root", async () => {
  const { root, sailDir } = repo();
  write(root, 'shared/harness.ts', harnessModule());
  const resolved = resolvedOrThrow(await resolve(sailDir, { harness: { use: '../shared/harness.ts' } }));
  expect(resolved.entries.harness).toEqual({ use: '../shared/harness.ts', origin: 'repo:shared/harness.ts' });
});

interface Broken {
  label: string;
  port: Port;
  use: string;
  /** A module to write under `.sail/`, by its path there. */
  module?: [string, string];
  builtins?: Builtins;
  message: string;
}

const NO_DEFINITION = 'default-exports no adapter definition: an object with create()';
const OPEN_HARNESS = {
  create: () =>
    stubAdapter('harness', (a) => {
      const base = a.capabilities as () => object;
      a.capabilities = () => ({ ...base(), permissions: false });
    }),
};

const broken: Broken[] = [
  {
    label: 'an unknown built-in',
    port: 'workspace',
    use: 'git-worktee',
    message: "no built-in adapter 'git-worktee' fills workspace: the built-ins that do are fake, git-worktree",
  },
  {
    label: 'a built-in that fills another port',
    port: 'ticketSource',
    use: 'only',
    builtins: {
      ...builtin('only', 'harness', counting('harness', [])),
      ...builtin('other', 'ticketSource', counting('ticketSource', [])),
    },
    message: "no built-in adapter 'only' fills ticketSource: the built-ins that do are fake, linear, other",
  },
  {
    label: 'a path outside the repository',
    port: 'harness',
    use: '../../outside.ts',
    message: "'../../outside.ts' is outside the repository",
  },
  {
    label: 'a path with no file',
    port: 'harness',
    use: './adapters/nope.ts',
    message: ".sail/adapters/nope.ts doesn't exist",
  },
  {
    label: 'a module that throws on import',
    port: 'harness',
    use: './adapters/boom.ts',
    module: ['adapters/boom.ts', "throw new Error('boom');"],
    message: '.sail/adapters/boom.ts failed to load: boom',
  },
  {
    label: 'a module with no default export',
    port: 'harness',
    use: './adapters/none.ts',
    module: ['adapters/none.ts', 'export const x = 1;'],
    message: `.sail/adapters/none.ts ${NO_DEFINITION}`,
  },
  {
    label: 'a function as the default export',
    port: 'harness',
    use: './adapters/function.ts',
    module: ['adapters/function.ts', 'export default function () {}'],
    message: `.sail/adapters/function.ts ${NO_DEFINITION}`,
  },
  {
    label: 'a default export without create',
    port: 'harness',
    use: './adapters/nocreate.ts',
    module: ['adapters/nocreate.ts', 'export default { requires: () => [] };'],
    message: `.sail/adapters/nocreate.ts ${NO_DEFINITION}`,
  },
  {
    label: 'a versions that is not a function',
    port: 'harness',
    use: './adapters/badversions.ts',
    module: ['adapters/badversions.ts', 'export default { create() {}, versions: 3 };'],
    message: `.sail/adapters/badversions.ts ${NO_DEFINITION}`,
  },
  {
    label: 'a create that throws',
    port: 'harness',
    use: './adapters/throws.ts',
    module: ['adapters/throws.ts', "export default { create() { throw new Error('nope'); } };"],
    message: './adapters/throws.ts could not be created: nope',
  },
  {
    label: 'a create that returns a string',
    port: 'harness',
    use: './adapters/string.ts',
    module: ['adapters/string.ts', "export default { create: () => 'x' };"],
    message: './adapters/string.ts is not an adapter: it has no name',
  },
  {
    label: 'an adapter with no name',
    port: 'workspace',
    use: 'nameless',
    builtins: builtin('nameless', 'workspace', {
      create: () => stubAdapter('workspace', (a) => Reflect.deleteProperty(a, 'name')),
    }),
    message: 'nameless is not an adapter: it has no name',
  },
  {
    label: 'a harness without run',
    port: 'harness',
    use: 'norun',
    builtins: builtin('norun', 'harness', {
      create: () => stubAdapter('harness', (a) => Reflect.deleteProperty(a, 'run')),
    }),
    message: "norun doesn't implement harness: run() is missing",
  },
  {
    label: 'a module harness reporting no permissions',
    port: 'harness',
    use: './adapters/open.ts',
    module: ['adapters/open.ts', harnessModule().replace('permissions: true', 'permissions: false')],
    message: './adapters/open.ts enforces no permissions, which only the built-in fake may',
  },
];

test.each(broken)(
  '$label is one issue at its port, with no run directory made',
  async ({ port, use, module, builtins, message }) => {
    const { root, sailDir } = repo();
    if (module !== undefined) write(sailDir, ...module);
    const result = await resolve(sailDir, { [port]: { use } }, builtins === undefined ? {} : { builtins });
    expect(result).toEqual(issue(port, message));
    expect(JSON.stringify(readdirDeep(root))).not.toContain('.sail-runs');
  },
);

/** Every path under `root`, relative: what a refused resolve must not have added to. */
function readdirDeep(root: string): string[] {
  return [...new Bun.Glob('**/*').scanSync({ cwd: root, dot: true, onlyFiles: false })];
}

test.each<[string, string, string]>([
  ['the repository itself', '../', "'../' is outside the repository"],
  ['a folder', './adapters', '.sail/adapters is not a file'],
])('a module path to %s is one issue at its port', async (_, use, message) => {
  const { sailDir } = repo();
  write(sailDir, 'adapters/echo.ts', harnessModule());
  expect(await resolve(sailDir, { harness: { use } })).toEqual(issue('harness', message));
});

test("a folder in the repository whose name starts with '..' is inside it", async () => {
  const { root, sailDir } = repo();
  write(root, '..shared/harness.ts', harnessModule());
  const resolved = resolvedOrThrow(await resolve(sailDir, { harness: { use: '../..shared/harness.ts' } }));
  expect(resolved.entries.harness).toEqual({ use: '../..shared/harness.ts', origin: 'repo:..shared/harness.ts' });
});

/** A folder outside every repository, holding a harness module that marks `flag` on `globalThis` when it is imported. */
function outside(flag: string): { dir: string; file: string } {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'sail-outside-')));
  roots.push(dir);
  const file = join(dir, 'harness.ts');
  writeFileSync(file, `globalThis.${flag} = true;\n${harnessModule()}`);
  return { dir, file };
}

const marked = (flag: string) => (globalThis as Record<string, unknown>)[flag];

test('a module path that is a symlink to a file outside the repository is refused before it is imported', async () => {
  const { root, sailDir } = repo();
  const { file } = outside('__importedThroughFileLink');
  mkdirSync(join(sailDir, 'adapters'));
  symlinkSync(file, join(sailDir, 'adapters', 'link.ts'));
  const result = await resolve(sailDir, { harness: { use: './adapters/link.ts' } });
  expect(result).toEqual(issue('harness', '.sail/adapters/link.ts links outside the repository'));
  expect(marked('__importedThroughFileLink')).toBeUndefined();
  expect(JSON.stringify(readdirDeep(root))).not.toContain('.sail-runs');
});

test('a module path through a symlinked folder outside the repository is refused before it is imported', async () => {
  const { sailDir } = repo();
  const { dir } = outside('__importedThroughFolderLink');
  symlinkSync(dir, join(sailDir, 'linked'));
  const result = await resolve(sailDir, { harness: { use: './linked/harness.ts' } });
  expect(result).toEqual(issue('harness', '.sail/linked/harness.ts links outside the repository'));
  expect(marked('__importedThroughFolderLink')).toBeUndefined();
});

test('a symlink to a module inside the repository resolves, and its origin is the path project.yaml names', async () => {
  const { root, sailDir } = repo();
  write(root, 'shared/harness.ts', harnessModule());
  mkdirSync(join(sailDir, 'adapters'));
  symlinkSync(join(root, 'shared', 'harness.ts'), join(sailDir, 'adapters', 'link.ts'));
  const resolved = resolvedOrThrow(await resolve(sailDir, { harness: { use: './adapters/link.ts' } }));
  expect(resolved.ports.harness?.name).toBe('echo');
  expect(resolved.entries.harness).toEqual({ use: './adapters/link.ts', origin: 'repo:.sail/adapters/link.ts' });
});

test.each([
  [
    'capabilities() that throws',
    () => {
      throw new Error('no capabilities');
    },
    '',
  ],
  ['capabilities() that returns {}', () => ({}), 'structuredOutput'],
])(
  'a harness with %s is one issue saying its capabilities are not harness capabilities',
  async (_, capabilities, named) => {
    const { sailDir } = repo();
    const builtins = builtin('weak', 'harness', {
      create: () => stubAdapter('harness', (a) => (a.capabilities = capabilities)),
    });
    const result = await resolve(sailDir, { harness: { use: 'weak' } }, { builtins });
    expect(result).toEqual({
      issues: [
        {
          path: '/adapters/harness',
          message: expect.stringMatching(/^weak's capabilities\(\) are not harness capabilities: /),
        },
      ],
    });
    expect('issues' in result ? result.issues[0]?.message : '').toContain(named);
  },
);

test('the built-in fake harness, which reports no permissions, resolves, and a built-in that is not the fake is refused for the same', async () => {
  const { sailDir } = repo();
  const fake = resolvedOrThrow(await resolve(sailDir, {}));
  expect(fake.ports.harness?.capabilities().permissions).toBe(false);
  const builtins = builtin('open', 'harness', OPEN_HARNESS);
  const refused = await resolve(sailDir, { harness: { use: 'open' } }, { builtins });
  expect(refused).toEqual(issue('harness', 'open enforces no permissions, which only the built-in fake may'));
});

test('two ports broken at pass one give two issues in port order, and no definition is created', async () => {
  const { sailDir } = repo();
  const made: string[] = [];
  const result = await resolve(
    sailDir,
    { ticketSource: { use: 'nope1' }, workspace: { use: 'nope2' }, harness: { use: 'counting' } },
    { builtins: builtin('counting', 'harness', counting('harness', made)) },
  );
  expect(result).toEqual({
    issues: [
      {
        path: '/adapters/ticketSource',
        message: "no built-in adapter 'nope1' fills ticketSource: the built-ins that do are fake, linear",
      },
      {
        path: '/adapters/workspace',
        message: "no built-in adapter 'nope2' fills workspace: the built-ins that do are fake, git-worktree",
      },
    ],
  });
  expect(made).toEqual([]);
});

// TASK-005

/** Resolves with the harness `definition` as the built-in `only`, and a ticket-source `spy` that counts what is created. */
async function withHarness(definition: object, env: Env = {}, made: string[] = []) {
  const { sailDir } = repo();
  const builtins = {
    ...builtin('only', 'harness', definition),
    ...builtin('spy', 'ticketSource', counting('ticketSource', made, 'ticketSource')),
  };
  return resolve(sailDir, { harness: { use: 'only' }, ticketSource: { use: 'spy' } }, { builtins, env });
}

const harness = (members: object = {}) => ({ create: () => stubAdapter('harness'), ...members });

test.each<[string, Env]>([
  ['unset', {}],
  ['undefined', { A_TOKEN: undefined }],
  ['empty', { A_TOKEN: '' }],
])('a required variable that is %s is one issue, and no port is created', async (_, env) => {
  const made: string[] = [];
  const result = await withHarness(harness({ requires: () => ['A_TOKEN'] }), env, made);
  expect(result).toEqual(issue('harness', 'needs A_TOKEN, which is not set'));
  expect(made).toEqual([]);
});

test('an entry that lists alternatives is met by any one of them, and refused naming all of them', async () => {
  const either = harness({ requires: () => [['A_TOKEN', 'B_TOKEN'], 'C_KEY'] });
  expect(resolvedOrThrow(await withHarness(either, { B_TOKEN: 'x', C_KEY: 'y' })).ports.harness?.name).toBe('stub');
  expect(await withHarness(either, { A_TOKEN: '', C_KEY: 'y' })).toEqual(
    issue('harness', 'needs one of A_TOKEN, B_TOKEN, none of which is set'),
  );
  expect(await withHarness(either, { A_TOKEN: 'x' })).toEqual(issue('harness', 'needs C_KEY, which is not set'));
});

test('an empty list of alternatives is not environment variable names', async () => {
  expect(await withHarness(harness({ requires: () => [[]] }))).toEqual(
    issue('harness', "only's requires() must return environment variable names"),
  );
});

test('every missing variable is reported, one issue each, in port order', async () => {
  const { sailDir } = repo();
  const builtins = {
    ...builtin('needy', 'ticketSource', { create: () => stubAdapter('ticketSource'), requires: () => ['T_KEY'] }),
    ...builtin('only', 'harness', harness({ requires: () => ['A_TOKEN', 'B_TOKEN'] })),
  };
  const result = await resolve(sailDir, { ticketSource: { use: 'needy' }, harness: { use: 'only' } }, { builtins });
  expect(result).toEqual({
    issues: [
      { path: '/adapters/ticketSource', message: 'needs T_KEY, which is not set' },
      { path: '/adapters/harness', message: 'needs A_TOKEN, which is not set' },
      { path: '/adapters/harness', message: 'needs B_TOKEN, which is not set' },
    ],
  });
});

test("requires gets the entry's options and the environment, so one adapter can need a key unless a flag is set", async () => {
  const seen: unknown[][] = [];
  const definition = harness({
    requires: (options: unknown, env: Env) => {
      seen.push([options, env]);
      return env.USE_CLOUD === undefined ? ['A_TOKEN'] : [];
    },
  });
  const { sailDir } = repo();
  const builtins = builtin('only', 'harness', definition);
  const env = { USE_CLOUD: '1' };
  const cloud = resolvedOrThrow(await resolve(sailDir, { harness: { use: 'only', region: 'eu' } }, { builtins, env }));
  expect(cloud.ports.harness?.name).toBe('stub');
  expect(seen).toEqual([[{ region: 'eu' }, env]]);
  expect(seen[0]?.[1]).toBe(env);
  const direct = await resolve(sailDir, { harness: { use: 'only' } }, { builtins });
  expect(direct).toEqual(issue('harness', 'needs A_TOKEN, which is not set'));
});

test('a harness requires() gets the model ids the aliases route to it, and another port gets none', async () => {
  const seen: Record<string, unknown> = {};
  const recording = (name: string) => ({
    create: () => stubAdapter('harness'),
    requires: (_options: unknown, _env: Env, models: unknown) => {
      seen[name] = models;
      return [];
    },
  });
  const { sailDir } = repo();
  const config = configOf({ harness: { use: 'main' }, ticketSource: { use: 'tickets' } });
  const resolved = resolvedOrThrow(
    await resolveAdapters({
      sailDir,
      config: {
        ...config,
        adapters: { ...config.adapters, harnesses: { other: { use: 'second' } } },
        models: {
          default: 'groq/openai/gpt-oss-120b',
          deep: { harness: 'other', model: 'openai/gpt-5' },
          same: 'groq/openai/gpt-oss-120b',
        },
      },
      builtins: {
        ...BUILTINS,
        ...builtin('main', 'harness', recording('main')),
        ...builtin('second', 'harness', recording('second')),
        ...builtin('tickets', 'ticketSource', {
          create: () => stubAdapter('ticketSource'),
          requires: (_options: unknown, _env: Env, models: unknown) => {
            seen.tickets = models;
            return [];
          },
        }),
      },
      env: {},
    }),
  );
  expect(seen).toEqual({ main: ['groq/openai/gpt-oss-120b'], tickets: [] });
  const named = await resolved.harnesses(['other']);
  if ('issues' in named) throw new Error(JSON.stringify(named.issues));
  expect(seen.second).toEqual(['openai/gpt-5']);
});

test('with the variable set it resolves, and its value is in no entry', async () => {
  const resolved = resolvedOrThrow(
    await withHarness(harness({ requires: () => ['A_TOKEN'] }), { A_TOKEN: 's3cr3t-token-value' }),
  );
  expect(resolved.ports.harness?.name).toBe('stub');
  expect(JSON.stringify(resolved.entries)).not.toContain('s3cr3t-token-value');
});

test.each<[string, () => unknown, string]>([
  [
    'throws',
    () => {
      throw new Error('kaput');
    },
    "only's requires() failed: kaput",
  ],
  ['returns a string', () => 'A_TOKEN', "only's requires() must return environment variable names"],
  ['returns an empty name', () => [''], "only's requires() must return environment variable names"],
])('a requires that %s is one issue', async (_, requires, message) => {
  expect(await withHarness(harness({ requires }))).toEqual(issue('harness', message));
});

test('a declared versions is recorded in the entry, and a header carrying it validates against sail.run.v1', async () => {
  const resolved = resolvedOrThrow(await withHarness(harness({ versions: () => ({ echo: '1.0.0' }) })));
  expect(resolved.entries.harness).toEqual({ use: 'only', origin: 'builtin', versions: { echo: '1.0.0' } });
  const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as RunHeader;
  expect(validateRunHeader({ ...golden, adapters: resolved.entries })).toEqual([]);
});

test.each<[string, object]>([
  ['declares none', harness()],
  ['declares an empty one', harness({ versions: () => ({}) })],
])('an adapter that %s has an entry with no versions key, beside one that does', async (_, plain) => {
  const { sailDir } = repo();
  const builtins = {
    ...builtin('plain', 'harness', plain),
    ...builtin('versioned', 'ticketSource', {
      create: () => stubAdapter('ticketSource'),
      versions: () => ({ lib: '2.0.0' }),
    }),
  };
  const resolved = resolvedOrThrow(
    await resolve(sailDir, { harness: { use: 'plain' }, ticketSource: { use: 'versioned' } }, { builtins }),
  );
  expect(resolved.entries.ticketSource.versions).toEqual({ lib: '2.0.0' });
  expect(Object.keys(resolved.entries.harness).sort()).toEqual(['origin', 'use']);
});

test.each<[string, () => unknown, string]>([
  [
    'throws',
    () => {
      throw new Error('oops');
    },
    "only's versions() failed: oops",
  ],
  ['returns a number as a version', () => ({ echo: 1 }), "only's versions() must return names and versions"],
  ['returns an array', () => ['1.0.0'], "only's versions() must return names and versions"],
  ['returns an empty name', () => ({ '': '1.0.0' }), "only's versions() must return names and versions"],
  ['returns a promise', async () => ({ echo: '1.0.0' }), "only's versions() must return names and versions"],
])('a versions that %s is one issue', async (_, versions, message) => {
  expect(await withHarness(harness({ versions }))).toEqual(issue('harness', message));
});

const rejects = async () => {
  throw new Error('probe failed');
};

test.each<[string, object, string]>([
  ['requires', harness({ requires: rejects }), "only's requires() must return environment variable names"],
  ['versions', harness({ versions: rejects }), "only's versions() must return names and versions"],
  [
    'capabilities',
    { create: () => stubAdapter('harness', (a) => (a.capabilities = rejects)) },
    "only's capabilities() are not harness capabilities: ",
  ],
])(
  'a %s that returns a rejected promise is one issue, and its rejection goes nowhere',
  async (_, definition, message) => {
    const unhandled: unknown[] = [];
    const listen = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', listen);
    try {
      const result = await withHarness(definition);
      expect('issues' in result ? result.issues : result).toEqual([
        { path: '/adapters/harness', message: expect.stringMatching(new RegExp(`^${RegExp.escape(message)}`)) },
      ]);
      await Bun.sleep(20);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', listen);
    }
  },
);

test("a version named 'issue' is recorded like any other", async () => {
  const resolved = resolvedOrThrow(await withHarness(harness({ versions: () => ({ issue: '4.2.0' }) })));
  expect(resolved.entries.harness).toEqual({ use: 'only', origin: 'builtin', versions: { issue: '4.2.0' } });
  const golden = JSON.parse(readFileSync(GOLDEN, 'utf8')) as RunHeader;
  expect(validateRunHeader({ ...golden, adapters: resolved.entries })).toEqual([]);
});

// The relay (D8): what the adapters emit, on its way to the run that is going.

const FETCHED: ProviderEvent = {
  type: 'ticket:fetched',
  ticketKey: 'FAKE-1',
  title: 'Add a --shout flag to the greet command',
  url: 'fake://tickets/FAKE-1',
  comments: 1,
  links: 0,
  attachments: 0,
  durationMs: 3,
};
const LEASED: ProviderEvent = { type: 'workspace:leased', remote: 'fake://codehost/fixture', branch: 'sail/FAKE-1' };
const FIXTURE_SAIL = join(import.meta.dir, '..', 'fixtures', 'repo', '.sail');

/** Resolves `ports` of the fixture repository's config, with `emit` when one is given. */
async function resolveFixture<P extends Port = Port>(
  options: { ports?: readonly P[]; emit?: (event: ProviderEvent) => void } = {},
) {
  const config = readConfig(FIXTURE_SAIL);
  if ('issues' in config) throw new Error(JSON.stringify(config.issues));
  const resolved = await resolveAdapters({ sailDir: FIXTURE_SAIL, config, builtins: BUILTINS, env: {}, ...options });
  if ('issues' in resolved) throw new Error(JSON.stringify(resolved.issues));
  return resolved;
}

test('a relay hands each event to the sink attached to it, drops what it is given with none, and takes a new sink once the first is detached', () => {
  const relay = providerRelay();
  expect(() => relay.emit(FETCHED)).not.toThrow();
  const first: ProviderEvent[] = [];
  const detach = relay.attach((event) => first.push(event));
  relay.emit(FETCHED);
  relay.emit(LEASED);
  expect(first).toEqual([FETCHED, LEASED]);
  expect(first[0]).toBe(FETCHED);

  detach();
  relay.emit(FETCHED);
  expect(first).toHaveLength(2);
  const second: ProviderEvent[] = [];
  relay.attach((event) => second.push(event));
  relay.emit(LEASED);
  expect(second).toEqual([LEASED]);
  expect(first).toHaveLength(2);
});

test('a second sink while one is attached throws, and the first keeps receiving', () => {
  const relay = providerRelay();
  const first: ProviderEvent[] = [];
  relay.attach((event) => first.push(event));
  expect(() => relay.attach(() => undefined)).toThrow(/already attached/);
  relay.emit(FETCHED);
  expect(first).toEqual([FETCHED]);
});

test("resolveAdapters gives a relay its adapters emit into: an attached sink sees a get's ticket:fetched, and an emit given in the options receives every event, sink or not", async () => {
  const given: ProviderEvent[] = [];
  const resolved = await resolveFixture({ emit: (event) => given.push(event) });
  await resolved.ports.ticketSource.get('FAKE-1');
  const seen: ProviderEvent[] = [];
  const detach = resolved.relay.attach((event) => seen.push(event));
  await resolved.ports.ticketSource.get('FAKE-1');
  detach();
  await resolved.ports.ticketSource.get('FAKE-1');

  // What the event names of its ticket is the fake's to say: test/ports/ticket-source.suite.ts holds it.
  expect(timed(seen)).toMatchObject([
    { type: 'ticket:fetched', ticketKey: 'FAKE-1', comments: 1, links: 0, attachments: 0, durationMs: 'ms' },
  ]);
  expect(given.map((event) => event.type)).toEqual(['ticket:fetched', 'ticket:fetched', 'ticket:fetched']);
  expect(given[1]).toBe(seen[0] as ProviderEvent);
});

test('resolving a subset of the ports gives a relay too, which the adapters resolved emit into', async () => {
  const resolved = await resolveFixture({ ports: ['ticketSource'] });
  expect(Object.keys(resolved.ports)).toEqual(['ticketSource']);
  const seen: ProviderEvent[] = [];
  resolved.relay.attach((event) => seen.push(event));
  await resolved.ports.ticketSource.get('FAKE-2');
  expect(seen).toMatchObject([{ type: 'ticket:fetched', ticketKey: 'FAKE-2', comments: 0 }]);

  // A harness alone emits nothing through it, and still has one to attach to.
  const harness = await resolveFixture({ ports: ['harness'] });
  const detach = harness.relay.attach(() => undefined);
  expect(() => harness.relay.attach(() => undefined)).toThrow(/already attached/);
  detach();
});

// Named harnesses: resolved on reach, from `adapters.harnesses`, with issues at /adapters/harnesses/<name>.

function withHarnesses(harnesses: Record<string, AdapterConfig>): ProjectConfig {
  const config = configOf({});
  return { ...config, adapters: { ...config.adapters, harnesses } };
}

test('a named harness on the fake resolves to a harness and a builtin entry, and a name no one asks for is never loaded', async () => {
  const { sailDir } = repo();
  const resolved = resolvedOrThrow(
    await resolveAdapters({
      sailDir,
      config: withHarnesses({ second: { use: 'fake' }, broken: { use: './adapters/missing.ts' } }),
      builtins: BUILTINS,
      env: {},
    }),
  );
  const named = await resolved.harnesses(['second']);
  if ('issues' in named) throw new Error(JSON.stringify(named.issues));
  expect(Object.keys(named.ports)).toEqual(['second']);
  expect(named.ports.second?.name).toBe('fake');
  expect(named.entries).toEqual({ second: FAKE });
});

test('a named harness whose requires() lacks a variable is an issue at /adapters/harnesses/<name> naming it, and one that is set resolves', async () => {
  const { sailDir } = repo();
  write(sailDir, 'adapters/echo.ts', harnessModule("requires: () => ['ECHO_TOKEN'],"));
  const resolveWith = async (env: Env) => {
    const resolved = resolvedOrThrow(
      await resolveAdapters({
        sailDir,
        config: {
          ...withHarnesses({ echo: { use: './adapters/echo.ts' } }),
          models: { deep: { harness: 'echo', model: 'm' } },
        },
        builtins: BUILTINS,
        env,
      }),
    );
    return resolved.harnesses(['echo']);
  };
  expect(await resolveWith({})).toEqual({
    issues: [{ path: '/adapters/harnesses/echo', message: 'needs ECHO_TOKEN, which is not set' }],
  });
  const named = await resolveWith({ ECHO_TOKEN: 'x' });
  if ('issues' in named) throw new Error(JSON.stringify(named.issues));
  expect(named.ports.echo?.name).toBe('echo');
  expect(named.entries.echo).toEqual({ use: './adapters/echo.ts', origin: 'repo:.sail/adapters/echo.ts' });
});

test('a named harness that cannot be found is an issue at /adapters/harnesses/<name>', async () => {
  const { sailDir } = repo();
  const resolved = resolvedOrThrow(
    await resolveAdapters({
      sailDir,
      config: withHarnesses({ codex: { use: 'codex' } }),
      builtins: BUILTINS,
      env: {},
    }),
  );
  const result = await resolved.harnesses(['codex']);
  expect(result).toEqual({
    issues: [
      {
        path: '/adapters/harnesses/codex',
        message: expect.stringContaining("no built-in adapter 'codex' fills harness"),
      },
    ],
  });
});

test('a named harness emits into the relay a run attaches, and into the emit the registry was given', async () => {
  const { sailDir } = repo();
  write(
    sailDir,
    'adapters/emitting.ts',
    `export default { create(options, context) {
      return { name: 'emitting', capabilities: () => (${HARNESS_CAPABILITIES}), run: async () => { context.emit({ type: 'workspace:leased', remote: 'r', branch: 'b' }); return {}; } };
    } };`,
  );
  const emitted: unknown[] = [];
  const resolved = resolvedOrThrow(
    await resolveAdapters({
      sailDir,
      config: withHarnesses({ emitting: { use: './adapters/emitting.ts' } }),
      builtins: BUILTINS,
      env: {},
      emit: (event) => emitted.push(event),
    }),
  );
  const seen: ProviderEvent[] = [];
  resolved.relay.attach((event) => seen.push(event));
  const named = await resolved.harnesses(['emitting']);
  if ('issues' in named) throw new Error(JSON.stringify(named.issues));
  await named.ports.emitting?.run({} as never);
  const leased = { type: 'workspace:leased', remote: 'r', branch: 'b' };
  expect(seen).toEqual([leased as never]);
  expect(emitted).toEqual([leased]);
});

// Model aliases: each harness the aliases route to says which of its models it can't run, before any run reaches one.

/** A harness definition whose checkModels() refuses each model in `unknown`, recording what it was asked. */
function checking(unknown: readonly string[], asked: string[][], options: object[] = []): object {
  return {
    create: () => stubAdapter('harness'),
    checkModels: async (given: object, _env: Env, models: readonly string[]) => {
      asked.push([...models]);
      options.push(given);
      return models
        .filter((model) => unknown.includes(model))
        .map((model) => ({ model, problem: `no model ${model}` }));
    },
  };
}

function aliased(models: ProjectConfig['models'], harnesses?: Record<string, AdapterConfig>): ProjectConfig {
  const config = configOf({ harness: { use: 'checked', region: 'eu' } });
  return { ...config, models, adapters: { ...config.adapters, ...(harnesses === undefined ? {} : { harnesses }) } };
}

test('a model alias whose harness cannot run its model is an issue at /models/<alias>, naming the model and harness', async () => {
  const { sailDir } = repo();
  const asked: string[][] = [];
  const options: object[] = [];
  const builtins = {
    ...builtin('checked', 'harness', checking(['typo-1'], asked, options)),
    ...builtin('second', 'harness', checking(['typo-2'], asked)),
  } as Builtins;
  const config = aliased(
    {
      default: 'good-1',
      deep: 'typo-1',
      also: 'typo-1',
      terra: { harness: 'codex', model: 'typo-2' },
      sol: { harness: 'codex', model: 'good-2' },
    },
    { codex: { use: 'second' } },
  );
  const { issues, warnings } = await checkModelAliases({
    sailDir,
    config,
    builtins: { ...BUILTINS, ...builtins },
    env: {},
  });
  expect({ issues, warnings, asked, options }).toEqual({
    warnings: [],
    issues: [
      { path: '/models/deep', message: 'typo-1 on checked: no model typo-1' },
      { path: '/models/also', message: 'typo-1 on checked: no model typo-1' },
      { path: '/models/terra', message: 'typo-2 on codex (second): no model typo-2' },
    ],
    asked: [
      ['good-1', 'typo-1'],
      ['typo-2', 'good-2'],
    ],
    options: [{ region: 'eu' }],
  });
});

test('a backup whose harness cannot run its model is an issue at /models/<alias>/backups/<i>, and its model reaches checkModels()', async () => {
  const { sailDir } = repo();
  const asked: string[][] = [];
  const builtins = {
    ...builtin('checked', 'harness', checking(['typo-1'], asked)),
    ...builtin('second', 'harness', checking(['typo-2'], asked)),
  } as Builtins;
  const config = aliased(
    { default: { model: 'good-1', backups: ['typo-1', { harness: 'codex', model: 'typo-2' }] } },
    { codex: { use: 'second' } },
  );
  const { issues, warnings } = await checkModelAliases({
    sailDir,
    config,
    builtins: { ...BUILTINS, ...builtins },
    env: {},
  });
  expect({ issues, warnings, asked }).toEqual({
    warnings: [],
    issues: [
      { path: '/models/default/backups/0', message: 'typo-1 on checked: no model typo-1' },
      { path: '/models/default/backups/1', message: 'typo-2 on codex (second): no model typo-2' },
    ],
    asked: [['good-1', 'typo-1'], ['typo-2']],
  });
});

test('a harness with no checkModels(), or one the config does not name, is left to the run, and one that throws refuses its models', async () => {
  const { sailDir } = repo();
  const builtins = {
    ...builtin('checked', 'harness', { create: () => stubAdapter('harness') }),
    ...builtin('broken', 'harness', {
      create: () => stubAdapter('harness'),
      checkModels: async () => {
        throw new Error('catalog down');
      },
    }),
  } as Builtins;
  const quiet = aliased({ default: 'any' });
  const broken = aliased(
    { deep: { harness: 'b', model: 'm' }, gone: { harness: 'nowhere', model: 'x' } },
    { b: { use: 'broken' } },
  );
  const all = { ...BUILTINS, ...builtins };
  expect([
    await checkModelAliases({ sailDir, config: quiet, builtins: all, env: {} }),
    await checkModelAliases({ sailDir, config: broken, builtins: all, env: {} }),
  ]).toEqual([
    { issues: [], warnings: [] },
    {
      issues: [{ path: '/models/deep', message: 'm on b (broken): checkModels() failed: catalog down' }],
      warnings: [],
    },
  ]);
});

test('a problem marked missing a credential is a warning at a backup and an issue at a first model; an unmarked one at a backup is an issue', async () => {
  const { sailDir } = repo();
  const marked = ['cred-1', 'cred-2'];
  const builtins = {
    ...builtin('checked', 'harness', {
      create: () => stubAdapter('harness'),
      checkModels: async (_given: object, _env: Env, models: readonly string[]) =>
        models.flatMap((model) =>
          marked.includes(model)
            ? [{ model, problem: `no login for ${model}`, missing: 'credential' as const }]
            : model === 'typo-1'
              ? [{ model, problem: `no model ${model}` }]
              : [],
        ),
    }),
  } as Builtins;
  const config = aliased({
    default: { model: 'good-1', backups: ['cred-1', 'typo-1'] },
    first: { model: 'cred-2', backups: ['good-1'] },
    both: { model: 'cred-1', backups: ['cred-2'] },
  });
  expect(await checkModelAliases({ sailDir, config, builtins: { ...BUILTINS, ...builtins }, env: {} })).toEqual({
    issues: [
      { path: '/models/both', message: 'cred-1 on checked: no login for cred-1' },
      { path: '/models/default/backups/1', message: 'typo-1 on checked: no model typo-1' },
      { path: '/models/first', message: 'cred-2 on checked: no login for cred-2' },
    ],
    warnings: [
      { path: '/models/default/backups/0', message: 'cred-1 on checked: no login for cred-1' },
      { path: '/models/both/backups/0', message: 'cred-2 on checked: no login for cred-2' },
    ],
  });
});

test("with a root apart from sailDir, an adapter is handed that root and its runs directory, while a module path still loads from sailDir's copy", async () => {
  const clone = repo();
  const copy = repo();
  write(
    copy.sailDir,
    'adapters/echo.ts',
    `export default { create(options, context) {
      globalThis.__seenAtRoot = context;
      return { name: 'echo-copy', capabilities: () => (${HARNESS_CAPABILITIES}), run: async () => ({}) };
    } };`,
  );
  write(clone.sailDir, 'adapters/echo.ts', "throw new Error('the clone must not be loaded');");
  const resolved = resolvedOrThrow(
    await resolveAdapters({
      sailDir: copy.sailDir,
      root: clone.root,
      config: configOf({ harness: { use: './adapters/echo.ts' } }),
      builtins: BUILTINS,
      env: {},
    }),
  );
  const seen = (globalThis as unknown as { __seenAtRoot: Record<string, unknown> }).__seenAtRoot;
  expect({
    name: resolved.ports.harness?.name,
    root: seen.root,
    sailDir: seen.sailDir,
    runsDir: seen.runsDir,
    workspace: (await resolved.ports.workspace?.repository())?.url,
  }).toEqual({
    name: 'echo-copy',
    root: clone.root,
    sailDir: copy.sailDir,
    runsDir: join(clone.root, '.sail-runs'),
    workspace: 'fake://origin',
  });
});

// Credentials an adapter requires and the environment leaves unset are read from their sources.

const keyed = (seen: Env[], requires: unknown = ['LINEAR_API_KEY']) => ({
  requires: () => requires,
  create: (_options: unknown, context: { env: Env }) => {
    seen.push(context.env);
    return stubAdapter('ticketSource');
  },
});

const withTicketSource = (definition: object, lookup: CredentialLookup, env: Env = {}) => {
  const { sailDir } = repo();
  return resolveAdapters({
    sailDir,
    config: configOf({ ticketSource: { use: 'keyed' } }),
    builtins: { ...BUILTINS, ...builtin('keyed', 'ticketSource', definition) },
    env,
    credentials: lookup,
  });
};

test('an unset LINEAR_API_KEY that its source fills creates the adapter on the filled key, and credentials holds it', async () => {
  const seen: Env[] = [];
  const resolved = resolvedOrThrow(await withTicketSource(keyed(seen), async () => ({ value: 'lin_filled' })));
  expect(seen[0]?.LINEAR_API_KEY).toBe('lin_filled');
  expect(resolved.credentials).toEqual({ LINEAR_API_KEY: 'lin_filled' });
});

/** A ticket-source definition that keeps its context's refreshCredential, as an adapter whose token expires would. */
const refreshing = (kept: { refresh?: ((name: string) => Promise<string | undefined>) | undefined }) => ({
  requires: () => ['LINEAR_API_KEY'],
  create: (_options: unknown, context: { refreshCredential?: (name: string) => Promise<string | undefined> }) => {
    kept.refresh = context.refreshCredential;
    return stubAdapter('ticketSource');
  },
});

test("refreshCredential reads a source-filled credential again on each call, past the lookup's first answer", async () => {
  let reads = 0;
  const lookup: CredentialLookup = async () => ({ value: `lin_${++reads}` });
  const kept: { refresh?: ((name: string) => Promise<string | undefined>) | undefined } = {};
  resolvedOrThrow(await withTicketSource(refreshing(kept), lookup));
  expect([await kept.refresh?.('LINEAR_API_KEY'), await kept.refresh?.('LINEAR_API_KEY')]).toEqual(['lin_2', 'lin_3']);
});

test('refreshCredential leaves a credential the environment set, and one no source filled, unread', async () => {
  const asked: string[] = [];
  const lookup: CredentialLookup = async (name) => {
    asked.push(name);
    return { value: 'from-source' };
  };
  const kept: { refresh?: ((name: string) => Promise<string | undefined>) | undefined } = {};
  resolvedOrThrow(await withTicketSource(refreshing(kept), lookup, { LINEAR_API_KEY: 'from-env' }));
  expect([await kept.refresh?.('LINEAR_API_KEY'), await kept.refresh?.('GITHUB_TOKEN'), asked]).toEqual([
    undefined,
    undefined,
    [],
  ]);
});

test('a variable set in the environment is not asked for', async () => {
  const asked: string[] = [];
  const seen: Env[] = [];
  const lookup: CredentialLookup = async (name) => {
    asked.push(name);
    return { value: 'other' };
  };
  const resolved = resolvedOrThrow(await withTicketSource(keyed(seen), lookup, { LINEAR_API_KEY: 'from-env' }));
  expect(asked).toEqual([]);
  expect(seen[0]?.LINEAR_API_KEY).toBe('from-env');
  expect(resolved.credentials).toEqual({});
});

test('a refusal says what the source held, and with the lookup off reads as before', async () => {
  const none = await withTicketSource(keyed([]), async () => ({
    unset: 'the keychain holds no linear-api-key item',
  }));
  expect(none).toEqual(
    issue('ticketSource', 'needs LINEAR_API_KEY, which is not set, and the keychain holds no linear-api-key item'),
  );
  const off = await withTicketSource(keyed([]), async () => ({ unset: '' }));
  expect(off).toEqual(issue('ticketSource', 'needs LINEAR_API_KEY, which is not set'));
});

test('a group of alternatives names what was tried for it', async () => {
  const result = await withTicketSource(keyed([], [['SAIL_GITHUB_TOKEN', 'GITHUB_TOKEN']]), async () => ({
    unset: 'gh auth token gave none',
  }));
  expect(result).toEqual(
    issue(
      'ticketSource',
      'needs one of SAIL_GITHUB_TOKEN, GITHUB_TOKEN, none of which is set, and gh auth token gave none',
    ),
  );
});

test('a lookup error is an issue at the port naming the item, and nothing is created', async () => {
  const seen: Env[] = [];
  const result = await withTicketSource(keyed(seen), async () => ({
    error: 'the keychain refused its linear-api-key item: locked',
  }));
  expect(result).toEqual(issue('ticketSource', 'LINEAR_API_KEY: the keychain refused its linear-api-key item: locked'));
  expect(seen).toEqual([]);
});

test('a named harness reached through harnesses() is filled, and credentials gains it', async () => {
  const { sailDir } = repo();
  const seen: Env[] = [];
  const resolved = resolvedOrThrow(
    await resolveAdapters({
      sailDir,
      config: withHarnesses({ other: { use: 'keyed' } }),
      builtins: {
        ...BUILTINS,
        keyed: {
          harness: {
            requires: () => [['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']],
            create: (_o: unknown, context: { env: Env }) => {
              seen.push(context.env);
              return stubAdapter('harness');
            },
          },
        },
      } as unknown as Builtins,
      env: {},
      credentials: async (name) => (name === 'CLAUDE_CODE_OAUTH_TOKEN' ? { value: 'oauth-filled' } : { unset: '' }),
    }),
  );
  expect(resolved.credentials).toEqual({});
  const named = await resolved.harnesses(['other']);
  if ('issues' in named) throw new Error(JSON.stringify(named.issues));
  expect(seen[0]?.CLAUDE_CODE_OAUTH_TOKEN).toBe('oauth-filled');
  expect(resolved.credentials).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: 'oauth-filled' });
});

test('portVariables resolves on the filled environment', async () => {
  const resolved = resolvedOrThrow(
    await withTicketSource(
      {
        create: () => stubAdapter('ticketSource'),
        requires: (_o: unknown, env: Env) => (env.LINEAR_API_KEY === 'lin_filled' ? [] : ['LINEAR_API_KEY']),
      },
      async () => ({ value: 'lin_filled' }),
    ),
  );
  expect(await resolved.portVariables('ticketSource')).toEqual([]);
});

// A backup's variable: preflight requires no variable that only a backup needs, and missingCredential() says when a
// backup lacks its login or credential.

/** A harness whose requires() names KEY_<model> for each model it is given, and whose checkModels() answers `check`. */
const perModel = (check?: (model: string) => object | undefined) =>
  harness({
    requires: (_options: unknown, _env: Env, models: readonly string[] = []) => models.map((model) => `KEY_${model}`),
    ...(check === undefined
      ? {}
      : {
          checkModels: async (_options: unknown, _env: Env, models: readonly string[]) =>
            models.flatMap((model) => {
              const problem = check(model);
              return problem === undefined ? [] : [{ model, ...problem }];
            }),
        }),
  });

async function resolveKeyed(
  models: ProjectConfig['models'],
  env: Env,
  definition: object = perModel(),
  credentials?: CredentialLookup,
  harnesses?: Record<string, AdapterConfig>,
) {
  const { sailDir } = repo();
  const config = configOf({ harness: { use: 'keyed' } });
  return await resolveAdapters({
    sailDir,
    config: { ...config, models, adapters: { ...config.adapters, ...(harnesses === undefined ? {} : { harnesses }) } },
    builtins: { ...BUILTINS, ...builtin('keyed', 'harness', definition) },
    env,
    ...(credentials === undefined ? {} : { credentials }),
  });
}

test("preflight requires the variable of a first model and not one only a backup needs, and a first model's still refuses", async () => {
  const models = { default: { model: 'a', backups: ['b'] } };
  const resolved = resolvedOrThrow(await resolveKeyed(models, { KEY_a: 'x' }));
  expect(resolved.ports.harness?.name).toBe('stub');
  expect(await resolveKeyed(models, { KEY_b: 'x' })).toEqual(issue('harness', 'needs KEY_a, which is not set'));
});

test("a backup's variable that its credential source holds is filled, and one it lacks refuses nothing", async () => {
  const models = { default: { model: 'a', backups: ['b', 'c'] } };
  const lookup: CredentialLookup = async (name) =>
    name === 'KEY_b' ? { value: 'from-keychain' } : { unset: 'no item' };
  const resolved = resolvedOrThrow(await resolveKeyed(models, { KEY_a: 'x' }, perModel(), lookup));
  expect(resolved.credentials).toEqual({ KEY_b: 'from-keychain' });
});

test("a named harness that only backups route to resolves with its variable unset, and one an alias's first model routes to refuses", async () => {
  const harnesses = { backupOnly: { use: 'keyed' }, firstToo: { use: 'keyed' } };
  const models = {
    default: { model: 'a', backups: [{ harness: 'backupOnly', model: 'b' }] },
    deep: { harness: 'firstToo', model: 'c' },
  };
  const resolved = resolvedOrThrow(await resolveKeyed(models, { KEY_a: 'x' }, perModel(), undefined, harnesses));
  const only = await resolved.harnesses(['backupOnly']);
  if ('issues' in only) throw new Error(JSON.stringify(only.issues));
  expect(Object.keys(only.ports)).toEqual(['backupOnly']);
  expect(await resolved.harnesses(['firstToo'])).toEqual({
    issues: [{ path: '/adapters/harnesses/firstToo', message: 'needs KEY_c, which is not set' }],
  });
});

test('missingCredential() names the variable only a backup needs, passes on the marked problem of checkModels(), and answers undefined otherwise', async () => {
  const models = { default: { model: 'a', backups: ['b', 'marked', 'plain', 'fine'] } };
  const check = (model: string) =>
    model === 'marked'
      ? { problem: 'no login for marked', missing: 'credential' }
      : model === 'plain'
        ? { problem: 'no model plain' }
        : undefined;
  const resolved = resolvedOrThrow(
    await resolveKeyed(models, { KEY_a: 'x', KEY_marked: 'y', KEY_plain: 'y', KEY_fine: 'y' }, perModel(check)),
  );
  expect({
    unset: await resolved.missingCredential(undefined, 'b'),
    marked: await resolved.missingCredential(undefined, 'marked'),
    plain: await resolved.missingCredential(undefined, 'plain'),
    fine: await resolved.missingCredential(undefined, 'fine'),
  }).toEqual({
    unset: 'needs KEY_b, which is not set',
    marked: 'no login for marked',
    plain: undefined,
    fine: undefined,
  });
});

test('missingCredential() answers undefined for a definition with no checkModels() or one that throws, and sees a variable set later', async () => {
  const models = { default: { model: 'a', backups: ['b'] } };
  const env: Record<string, string> = { KEY_a: 'x' };
  const bare = resolvedOrThrow(await resolveKeyed(models, env, harness({ requires: () => [] })));
  expect(await bare.missingCredential(undefined, 'b')).toBeUndefined();
  const throwing = resolvedOrThrow(
    await resolveKeyed(
      models,
      { KEY_a: 'x', KEY_b: 'y' },
      perModel(() => {
        throw new Error('down');
      }),
    ),
  );
  expect(await throwing.missingCredential(undefined, 'b')).toBeUndefined();
  const later = resolvedOrThrow(await resolveKeyed(models, env));
  const before = await later.missingCredential(undefined, 'b');
  env.KEY_b = 'now';
  expect({ before, after: await later.missingCredential(undefined, 'b') }).toEqual({
    before: 'needs KEY_b, which is not set',
    after: undefined,
  });
});

test("a repository's credentials name the keychain item an unset variable is read from, through the security on the PATH", async () => {
  const bin = mkdtempSync(join(tmpdir(), 'sail-own-credential-'));
  writeFileSync(
    join(bin, 'security'),
    '#!/bin/sh\n[ "$3" = linear-api-key-web ] && { echo lin_web; exit 0; }\n[ "$3" = linear-api-key ] && { echo lin_sail; exit 0; }\nexit 44\n',
  );
  chmodSync(join(bin, 'security'), 0o755);
  try {
    const seen: Env[] = [];
    const { sailDir } = repo();
    const config = configOf({ ticketSource: { use: 'keyed' } });
    const resolved = resolvedOrThrow(
      await resolveAdapters({
        sailDir,
        config: { ...config, credentials: { LINEAR_API_KEY: { keychain: 'linear-api-key-web' } } },
        builtins: { ...BUILTINS, ...builtin('keyed', 'ticketSource', keyed(seen)) },
        env: { PATH: `${bin}:/usr/bin:/bin`, SAIL_CREDENTIAL_LOOKUP: 'on' },
      }),
    );
    expect(seen[0]?.LINEAR_API_KEY).toBe('lin_web');
    expect(resolved.credentials).toEqual({ LINEAR_API_KEY: 'lin_web' });
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test('refreshCredential asks `gh auth token` again through the PATH, where the first lookup answers once', async () => {
  // A gh whose every call hands out a new token, as one that refreshes an expired token does.
  const bin = mkdtempSync(join(tmpdir(), 'sail-gh-refresh-'));
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh\nn=$(cat "${bin}/n" 2>/dev/null || echo 0)\nn=$((n + 1))\necho $n > "${bin}/n"\necho gho_$n\n`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
  try {
    const kept: { refresh?: ((name: string) => Promise<string | undefined>) | undefined } = {};
    const seen: Env[] = [];
    const { sailDir } = repo();
    const definition = {
      ...refreshing(kept),
      requires: () => ['GITHUB_TOKEN'],
      create: (
        _options: unknown,
        context: { env: Env; refreshCredential?: (name: string) => Promise<string | undefined> },
      ) => {
        seen.push(context.env);
        kept.refresh = context.refreshCredential;
        return stubAdapter('ticketSource');
      },
    };
    resolvedOrThrow(
      await resolveAdapters({
        sailDir,
        config: configOf({ ticketSource: { use: 'keyed' } }),
        builtins: { ...BUILTINS, ...builtin('keyed', 'ticketSource', definition) },
        env: { PATH: `${bin}:/usr/bin:/bin`, SAIL_CREDENTIAL_LOOKUP: 'on' },
      }),
    );
    expect([seen[0]?.GITHUB_TOKEN, await kept.refresh?.('GITHUB_TOKEN'), await kept.refresh?.('GITHUB_TOKEN')]).toEqual(
      ['gho_1', 'gho_2', 'gho_3'],
    );
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});
