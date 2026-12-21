// The adapter registry: turns the config's four adapter entries into four adapters. A built-in is found by name among
// the definitions it is handed, and the repository's own is imported by module path. Anything it can't resolve, create
// or recognise as its port is an issue at `/adapters/<port>`.
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ProviderEmit, ProviderEvent } from '../events/types';
import {
  type AdapterDefinition,
  type AdapterOptions,
  type Builtins,
  type Env,
  type ModelProblem,
  PORT_CAPABILITIES,
  PORT_OPERATIONS,
  type PortAdapters,
} from '../ports/adapter';
import type { Harness } from '../ports/harness';
import { type AdapterConfig, PORTS, type Port, type ProjectConfig, type RunPort, targetsOf } from './config';
import { type CredentialLookup, fillCredentials, systemCredentials } from './credentials';
import { registerSail } from './definitions';
import { origin } from './roster';
import { RUNS_DIR } from './run-dir';
import type { AdapterEntry } from './run-header';
import type { SchemaIssue } from './schemas';

export interface ResolveOptions<P extends Port = RunPort> {
  sailDir: string;
  /** The repository the adapters work on: `dirname(sailDir)` when left out. Module paths still resolve under `sailDir`. */
  root?: string;
  config: ProjectConfig;
  builtins: Builtins;
  env: Env;
  emit?: ProviderEmit;
  now?: () => Date;
  /** The ports to resolve: all four unless given. A stage run in isolation needs only its harness. */
  ports?: readonly P[];
  /** Reads a credential the environment leaves unset: the fixed sources unless given. */
  credentials?: CredentialLookup;
}

/**
 * Where the adapters emit before a run exists to receive it: a run attaches its sink while it runs, and what is
 * emitted with none attached is dropped.
 */
export interface ProviderRelay {
  readonly emit: ProviderEmit;
  /** Hands every event to `sink` until the returned function is called. A second sink while one holds throws. */
  attach(sink: (event: ProviderEvent) => void): () => void;
}

export interface ResolvedAdapters<P extends Port = RunPort> {
  ports: Pick<PortAdapters, P>;
  entries: Record<P, AdapterEntry>;
  /** What every adapter created here emits into. */
  relay: ProviderRelay;
  /** Resolves, preflights and creates the named harnesses `names` name, emitting into the same relay. */
  harnesses(names: readonly string[]): Promise<NamedHarnesses | { issues: SchemaIssue[] }>;
  /** The environment names the adapter `port` names requires, resolved once from the same options, or why not. */
  portVariables(port: Port): ReturnType<typeof portVariables>;
  /**
   * Why a backup of `model` on the named harness `harness` (the default one when undefined) lacks its login or
   * credential: a variable only it needs that is unset, or the harness's own marked problem. Undefined when it has none,
   * and when the harness can't say. Asked afresh each time, and never throws.
   */
  missingCredential(harness: string | undefined, model: string): Promise<string | undefined>;
  /** The credentials filled from their sources, by variable name: the ports' and those of the named harnesses reached. */
  credentials: Record<string, string>;
}

/** The named harnesses a run reached, each created, with its entry for the run header. */
export interface NamedHarnesses {
  ports: Record<string, Harness>;
  entries: Record<string, AdapterEntry>;
}

/** A relay with no sink attached. */
export function providerRelay(): ProviderRelay {
  let attached: ((event: ProviderEvent) => void) | undefined;
  return {
    emit: (event) => attached?.(event),
    attach(sink) {
      if (attached !== undefined) {
        throw new Error('a run is already attached to these adapters: each run resolves its own, a bug in the caller');
      }
      attached = sink;
      return () => {
        if (attached === sink) attached = undefined;
      };
    },
  };
}

/** A definition found for a port, with where it came from. */
interface Found {
  definition: AdapterDefinition<unknown>;
  origin: string;
}

const isModulePath = (use: string) => use.startsWith('./') || use.startsWith('../');
/** Whether `path` is below `root`: the root itself is not. */
const isBelow = (root: string, path: string) => {
  const inside = relative(root, path);
  return inside !== '' && inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
};
const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/**
 * `value`, which an adapter's `requires()`, `versions()` or `capabilities()` returned. The registry refuses a promise
 * where it wants a value, and one that rejects later must not crash sail after the refusal.
 */
function unawaited(value: unknown): unknown {
  if (isObject(value) && typeof value.then === 'function') Promise.resolve(value).catch(() => undefined);
  return value;
}

/** The definition a module default-exports, or why it isn't one. */
function asDefinition(value: unknown): AdapterDefinition<unknown> | undefined {
  if (!isObject(value) || typeof value.create !== 'function') return undefined;
  for (const optional of ['requires', 'versions', 'checkModels']) {
    if (value[optional] !== undefined && typeof value[optional] !== 'function') return undefined;
  }
  return value as unknown as AdapterDefinition<unknown>;
}

/** Pass 1: the definition `use` names for `port`, or an issue. */
async function find(port: Port, use: string, options: ResolveOptions<Port>): Promise<Found | string> {
  if (!isModulePath(use)) {
    const definition = options.builtins[use]?.[port];
    if (definition) return { definition: definition as AdapterDefinition<unknown>, origin: 'builtin' };
    const fills = Object.keys(options.builtins)
      .filter((name) => options.builtins[name]?.[port])
      .sort();
    return `no built-in adapter '${use}' fills ${port}: the built-ins that do are ${fills.join(', ') || 'none'}`;
  }
  const root = dirname(options.sailDir);
  const path = resolve(options.sailDir, use);
  if (!isBelow(root, path)) return `'${use}' is outside the repository`;
  const at = origin(root, path).slice('repo:'.length);
  if (!existsSync(path)) return `${at} doesn't exist`;
  if (!statSync(path).isFile()) return `${at} is not a file`;
  // A symlink on the way can lead out of the repository, which the path alone doesn't show.
  const real = realpathSync(path);
  if (!isBelow(realpathSync(root), real)) return `${at} links outside the repository`;
  registerSail();
  let loaded: { default?: unknown };
  try {
    loaded = await import(real);
  } catch (error) {
    return `${at} failed to load: ${message(error)}`;
  }
  const definition = asDefinition(loaded.default);
  if (!definition) return `${at} default-exports no adapter definition: an object with create()`;
  return { definition, origin: origin(root, path) };
}

/** The model ids `config`'s aliases and their backups name on the named harness `harness`, or to the default one when it is undefined. */
function modelsOf(config: ProjectConfig, harness: string | undefined): string[] {
  const ids = Object.keys(config.models).flatMap((alias) =>
    (targetsOf(config, alias) ?? []).filter((target) => target.harness === harness).map((target) => target.model),
  );
  return [...new Set(ids)];
}

/** The model ids that are the first model of some alias, on the named harness `harness` or on the default one when it is undefined. */
function firstModelsOf(config: ProjectConfig, harness: string | undefined): string[] {
  const ids = Object.keys(config.models).flatMap((alias) => {
    const first = targetsOf(config, alias)?.[0];
    return first !== undefined && first.harness === harness ? [first.model] : [];
  });
  return [...new Set(ids)];
}

/** Required environment names without instantiating an adapter. */
export async function portVariables(
  options: ResolveOptions<Port>,
  port: Port,
): Promise<readonly string[] | { problem: string }> {
  const config = options.config.adapters[port];
  // Only Jev may be left out of the config: a step that declares it then gets none, and its `sail port jev` refuses.
  if (config === undefined) return port === 'jev' ? [] : { problem: `${port} is not configured in project.yaml` };
  try {
    const found = await find(port, config.use, options);
    if (typeof found === 'string') return { problem: `${port}: ${found}` };
    const { use, ...adapterOptions } = config;
    const names = requiredNames(use, found, adapterOptions, options.env, []);
    if ('problem' in names) return { problem: `${port}: ${names.problem}` };
    return [...new Set(names.flat())];
  } catch (error) {
    return { problem: `${port}: ${message(error)}` };
  }
}

/** Lazily resolves only the ports reached, once per run or isolated stage. */
export function portVariableResolver(options: ResolveOptions<Port>): (port: Port) => ReturnType<typeof portVariables> {
  const cache = new Map<Port, ReturnType<typeof portVariables>>();
  return (port) => {
    let result = cache.get(port);
    if (result === undefined) {
      result = portVariables(options, port);
      cache.set(port, result);
    }
    return result;
  };
}

function requiredNames(
  use: string,
  found: Found,
  options: AdapterOptions,
  env: Env,
  models: readonly string[],
): (string | string[])[] | { problem: string } {
  if (found.definition.requires === undefined) return [];
  let names: unknown;
  try {
    names = unawaited(found.definition.requires(options, env, models));
  } catch (error) {
    return { problem: `${use}'s requires() failed: ${message(error)}` };
  }
  const isName = (name: unknown): boolean => typeof name === 'string' && name !== '';
  const isEntry = (entry: unknown): boolean =>
    isName(entry) || (Array.isArray(entry) && entry.length > 0 && entry.every(isName));
  if (!Array.isArray(names) || !names.every(isEntry)) {
    return { problem: `${use}'s requires() must return environment variable names` };
  }
  return names as (string | string[])[];
}

/** Pass 2: the issues for each environment variable `found` needs and `env` lacks, or none of the alternatives it lists. */
function preflight(
  names: ReturnType<typeof requiredNames>,
  env: Env,
  tried: Readonly<Record<string, string>>,
): string[] {
  if ('problem' in names) return [names.problem];
  const unset = (name: string): boolean => env[name] === undefined || env[name] === '';
  const after = (entry: string | string[]): string => {
    const what = tried[typeof entry === 'string' ? entry : entry.join(',')];
    return what === undefined ? '' : `, and ${what}`;
  };
  return (names as (string | string[])[]).flatMap((entry) => {
    if (typeof entry === 'string') return unset(entry) ? [`needs ${entry}, which is not set${after(entry)}`] : [];
    return entry.every(unset) ? [`needs one of ${entry.join(', ')}, none of which is set${after(entry)}`] : [];
  });
}

/** Fills what the sources hold of the `names` an adapter requires and `env` leaves unset. */
async function fillRequired(names: ReturnType<typeof requiredNames>, env: Env, lookup: CredentialLookup) {
  if ('problem' in names) return { filled: {}, tried: {}, errors: [] };
  return fillCredentials(names, env, lookup);
}

/**
 * Fills the names `all` lists beyond those `hard` lists, and puts them in `into`: a backup's variable its source holds
 * is there for the call that reaches it, and one it lacks or can't read refuses nothing.
 */
async function fillExtra(
  hard: ReturnType<typeof requiredNames>,
  all: ReturnType<typeof requiredNames>,
  env: Env,
  lookup: CredentialLookup,
  into: Record<string, string>,
): Promise<void> {
  if ('problem' in all) return;
  const known = new Set('problem' in hard ? [] : hard.map((entry) => JSON.stringify(entry)));
  const extra = all.filter((entry) => !known.has(JSON.stringify(entry)));
  if (extra.length === 0) return;
  Object.assign(into, (await fillRequired(extra, env, lookup)).filled);
}

/** An object written as `{ … }`: not an array, a promise or any other class's instance. */
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  isObject(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** The versions `found` declares, empty when it declares none, or why its versions() can't be read. */
function declared(use: string, found: Found): { versions: Record<string, string> } | { issue: string } {
  if (found.definition.versions === undefined) return { versions: {} };
  let versions: unknown;
  try {
    versions = unawaited(found.definition.versions());
  } catch (error) {
    return { issue: `${use}'s versions() failed: ${message(error)}` };
  }
  const named = isPlainObject(versions) ? Object.entries(versions) : undefined;
  if (named === undefined || named.some(([name, version]) => name === '' || typeof version !== 'string')) {
    return { issue: `${use}'s versions() must return names and versions` };
  }
  return { versions: Object.fromEntries(named) as Record<string, string> };
}

/** Pass 3: creates the adapter and checks it is its port's, or gives the issue. */
async function build(
  port: Port,
  use: string,
  found: Found,
  options: AdapterOptions,
  resolved: ResolveOptions<Port>,
  emit: ProviderEmit,
  refreshCredential?: (name: string) => Promise<string | undefined>,
): Promise<{ adapter: unknown } | { issue: string }> {
  const fail = (text: string) => ({ issue: text });
  let adapter: unknown;
  const root = resolved.root ?? dirname(resolved.sailDir);
  try {
    adapter = await found.definition.create(options, {
      root,
      sailDir: resolved.sailDir,
      runsDir: join(root, RUNS_DIR),
      env: resolved.env,
      emit,
      ...(resolved.now === undefined ? {} : { now: resolved.now }),
      ...(refreshCredential === undefined ? {} : { refreshCredential }),
    });
  } catch (error) {
    return fail(`${use} could not be created: ${message(error)}`);
  }
  if (!isObject(adapter) || typeof adapter.name !== 'string' || adapter.name === '') {
    return fail(`${use} is not an adapter: it has no name`);
  }
  const missing = PORT_OPERATIONS[port].filter((name) => typeof adapter[name] !== 'function');
  if (missing.length > 0)
    return fail(`${use} doesn't implement ${port}: ${missing.map((name) => `${name}()`).join(', ')} is missing`);
  let capabilities: unknown;
  try {
    capabilities = unawaited((adapter.capabilities as () => unknown)());
  } catch (error) {
    return fail(`${use}'s capabilities() are not ${port} capabilities: ${message(error)}`);
  }
  const parsed = PORT_CAPABILITIES[port].safeParse(capabilities);
  if (!parsed.success) return fail(`${use}'s capabilities() are not ${port} capabilities: ${parsed.error.message}`);
  const permissions = isObject(parsed.data) ? parsed.data.permissions : undefined;
  if (port === 'harness' && permissions === false && !(use === 'fake' && found.origin === 'builtin')) {
    return fail(`${use} enforces no permissions, which only the built-in fake may`);
  }
  return { adapter };
}

/**
 * Resolves, preflights and creates the four adapters, or gives every issue the first failing pass found. Given `ports`,
 * it does so for those alone: no other port's adapter is loaded, asked for its credentials or created. Every adapter
 * emits into one relay, and into `options.emit` when one is given.
 */
export async function resolveAdapters<P extends Port = RunPort>(
  options: ResolveOptions<P>,
): Promise<ResolvedAdapters<P> | { issues: SchemaIssue[] }> {
  const issues: SchemaIssue[] = [];
  const issue = (port: Port, text: string) => issues.push({ path: `/adapters/${port}`, message: text });
  const optionsOf = ({ use: _use, ...rest }: AdapterConfig): AdapterOptions => rest;
  const wanted: readonly Port[] = options.ports ?? PORTS;
  const relay = providerRelay();
  const emit: ProviderEmit = (event) => {
    options.emit?.(event);
    relay.emit(event);
  };

  const configs = {} as Record<Port, AdapterConfig>;
  for (const port of wanted) {
    const config = options.config.adapters[port];
    if (config === undefined) {
      issue(port, `is not set: name the adapter that fills ${port}, such as { use: typesafe }`);
    } else {
      configs[port] = config;
    }
  }
  if (issues.length > 0) return { issues };

  const found = {} as Record<Port, Found>;
  for (const port of wanted) {
    const result = await find(port, configs[port].use, options);
    if (typeof result === 'string') issue(port, result);
    else found[port] = result;
  }
  if (issues.length > 0) return { issues };

  const lookup = options.credentials ?? systemCredentials(options.env, {}, options.config.credentials);
  const credentials: Record<string, string> = {};
  const required = {} as Record<Port, ReturnType<typeof requiredNames>>;
  const tried = {} as Record<Port, Record<string, string>>;
  for (const port of wanted) {
    // A harness requires what its first models need; a backup's variable is filled but never required.
    const first = port === 'harness' ? firstModelsOf(options.config, undefined) : [];
    const every = port === 'harness' ? modelsOf(options.config, undefined) : [];
    const names = (models: readonly string[]) =>
      requiredNames(configs[port].use, found[port], optionsOf(configs[port]), options.env, models);
    required[port] = names(first);
    const read = await fillRequired(required[port], options.env, lookup);
    Object.assign(credentials, read.filled);
    tried[port] = read.tried;
    for (const text of read.errors) issue(port, text);
    if (every.length > first.length) await fillExtra(required[port], names(every), options.env, lookup, credentials);
  }
  if (issues.length > 0) return { issues };

  const env = Object.keys(credentials).length === 0 ? options.env : { ...options.env, ...credentials };
  const resolved: ResolveOptions<Port> = { ...options, env, credentials: lookup };
  // A credential a source filled is read again from a fresh lookup, since `lookup` asks each name once; one the
  // environment set is the operator's, and stays.
  const refreshCredential = async (name: string): Promise<string | undefined> => {
    if (!Object.hasOwn(credentials, name)) return undefined;
    const fresh = options.credentials ?? systemCredentials(options.env, {}, options.config.credentials);
    const answer = await fresh(name);
    return 'value' in answer ? answer.value : undefined;
  };
  for (const port of wanted) {
    for (const text of preflight(required[port], env, tried[port])) issue(port, text);
  }
  if (issues.length > 0) return { issues };

  const ports = {} as Record<Port, unknown>;
  const entries = {} as Record<Port, AdapterEntry>;
  for (const port of wanted) {
    const { use } = configs[port];
    const read = declared(use, found[port]);
    if ('issue' in read) {
      issue(port, read.issue);
      continue;
    }
    const { versions } = read;
    const built = await build(port, use, found[port], optionsOf(configs[port]), resolved, emit, refreshCredential);
    if ('issue' in built) {
      issue(port, built.issue);
      continue;
    }
    ports[port] = built.adapter;
    entries[port] = {
      use,
      origin: found[port].origin,
      ...(Object.keys(versions).length === 0 ? {} : { versions }),
    };
  }
  if (issues.length > 0) return { issues };
  const harnesses = (names: readonly string[]) => resolveHarnesses(resolved, names, emit, credentials);
  return {
    ports: ports as unknown as Pick<PortAdapters, P>,
    entries,
    relay,
    harnesses,
    portVariables: portVariableResolver(resolved),
    missingCredential: missingCredentialResolver(resolved, credentials),
    credentials,
  };
}

/**
 * Answers `ResolvedAdapters.missingCredential()`: why a backup on `harness` lacks its login or credential, or undefined.
 * It asks again on every call, so a login made during a run is seen by the next call that picks the backup.
 */
function missingCredentialResolver(
  options: ResolveOptions<Port>,
  credentials: Readonly<Record<string, string>>,
): ResolvedAdapters['missingCredential'] {
  return async (harness, model) => {
    try {
      const adapter =
        harness === undefined ? options.config.adapters.harness : options.config.adapters.harnesses?.[harness];
      if (adapter === undefined) return undefined;
      const found = await find('harness', adapter.use, options);
      if (typeof found === 'string') return undefined;
      const { use, ...rest } = adapter;
      const env = { ...options.env, ...credentials };
      const hard = requiredNames(use, found, rest, env, firstModelsOf(options.config, harness));
      const all = requiredNames(use, found, rest, env, [model]);
      if (!('problem' in hard) && !('problem' in all)) {
        const known = new Set(hard.map((entry) => JSON.stringify(entry)));
        const extra = all.filter((entry) => !known.has(JSON.stringify(entry)));
        const [unmet] = preflight(extra, env, {});
        if (unmet !== undefined) return unmet;
      }
      const problems = (await found.definition.checkModels?.(rest, env, [model])) ?? [];
      return problems.find((problem) => problem.model === model && problem.missing === 'credential')?.problem;
    } catch {
      return undefined;
    }
  };
}

/**
 * Resolves, preflights and creates the named harnesses `names` name in `adapters.harnesses`, or gives every issue the
 * first failing pass found, at `/adapters/harnesses/<name>`. No other named harness is loaded, asked for its
 * credentials or created.
 */
async function resolveHarnesses(
  options: ResolveOptions<Port>,
  names: readonly string[],
  emit: ProviderEmit,
  credentials: Record<string, string>,
): Promise<NamedHarnesses | { issues: SchemaIssue[] }> {
  const issues: SchemaIssue[] = [];
  const issue = (name: string, text: string) => issues.push({ path: `/adapters/harnesses/${name}`, message: text });
  const configOf = (name: string) => options.config.adapters.harnesses?.[name] as AdapterConfig;
  const optionsOf = (name: string): AdapterOptions => {
    const { use: _use, ...rest } = configOf(name);
    return rest;
  };

  const found: Record<string, Found> = {};
  for (const name of names) {
    const result = await find('harness', configOf(name).use, options);
    if (typeof result === 'string') issue(name, result);
    else found[name] = result;
  }
  if (issues.length > 0) return { issues };

  const lookup = options.credentials ?? systemCredentials(options.env, {}, options.config.credentials);
  const filled: Record<string, string> = {};
  const required: Record<string, ReturnType<typeof requiredNames>> = {};
  const tried: Record<string, Record<string, string>> = {};
  for (const name of names) {
    const names = (models: readonly string[]) =>
      requiredNames(configOf(name).use, found[name] as Found, optionsOf(name), options.env, models);
    required[name] = names(firstModelsOf(options.config, name));
    const read = await fillRequired(required[name], options.env, lookup);
    Object.assign(filled, read.filled);
    tried[name] = read.tried;
    for (const text of read.errors) issue(name, text);
    await fillExtra(required[name], names(modelsOf(options.config, name)), options.env, lookup, filled);
  }
  if (issues.length > 0) return { issues };
  const env = Object.keys(filled).length === 0 ? options.env : { ...options.env, ...filled };

  for (const name of names) {
    for (const text of preflight(required[name] as ReturnType<typeof requiredNames>, env, tried[name] ?? {}))
      issue(name, text);
  }
  if (issues.length > 0) return { issues };

  const ports: Record<string, Harness> = {};
  const entries: Record<string, AdapterEntry> = {};
  for (const name of names) {
    const { use } = configOf(name);
    const at = found[name] as Found;
    const read = declared(use, at);
    if ('issue' in read) {
      issue(name, read.issue);
      continue;
    }
    const built = await build('harness', use, at, optionsOf(name), { ...options, env }, emit);
    if ('issue' in built) {
      issue(name, built.issue);
      continue;
    }
    ports[name] = built.adapter as Harness;
    entries[name] = {
      use,
      origin: at.origin,
      ...(Object.keys(read.versions).length === 0 ? {} : { versions: read.versions }),
    };
  }
  if (issues.length > 0) return { issues };
  Object.assign(credentials, filled);
  return { ports, entries };
}

/**
 * Every model alias whose harness can't run its model, as an issue at `/models/<alias>`: each harness the aliases
 * route to, the default one or a named one, is asked for the model ids it is routed, the way a session would find
 * them. A harness that can't be found, or whose definition has no `checkModels()`, is the run's to refuse.
 * A problem a login or credential would fix (`missing: 'credential'`) at a backup is a warning instead, at
 * `/models/<alias>/backups/<n>`: a call that reaches the backup skips it.
 */
export async function checkModelAliases(
  options: Pick<ResolveOptions<Port>, 'sailDir' | 'config' | 'builtins' | 'env'>,
): Promise<{ issues: SchemaIssue[]; warnings: SchemaIssue[] }> {
  const { config } = options;
  const harnesses = new Set(
    Object.keys(config.models).flatMap((alias) => (targetsOf(config, alias) ?? []).map((target) => target.harness)),
  );
  const issues: SchemaIssue[] = [];
  const warnings: SchemaIssue[] = [];
  for (const name of harnesses) {
    const adapter = name === undefined ? config.adapters.harness : config.adapters.harnesses?.[name];
    if (adapter === undefined) continue;
    const found = await find('harness', adapter.use, options);
    if (typeof found === 'string' || found.definition.checkModels === undefined) continue;
    const { use: _use, ...rest } = adapter;
    let problems: readonly ModelProblem[];
    try {
      problems = await found.definition.checkModels(rest, options.env, modelsOf(config, name));
    } catch (error) {
      problems = modelsOf(config, name).map((model) => ({ model, problem: `checkModels() failed: ${message(error)}` }));
    }
    for (const { model, problem, missing } of problems) {
      for (const alias of Object.keys(config.models)) {
        (targetsOf(config, alias) ?? []).forEach((target, index) => {
          if (target.model !== model || target.harness !== name) return;
          const on = name === undefined ? adapter.use : `${name} (${adapter.use})`;
          const path = index === 0 ? `/models/${alias}` : `/models/${alias}/backups/${index - 1}`;
          const found = { path, message: `${model} on ${on}: ${problem}` };
          (missing === 'credential' && index > 0 ? warnings : issues).push(found);
        });
      }
    }
  }
  return { issues, warnings };
}
