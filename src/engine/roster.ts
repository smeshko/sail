// The roster: a run's intake and the stages its workflow reaches, each frozen with its origin as `sail.run.v1` shapes
// it. It records what the engine will use, not what was typed: a model alias is the model id it resolves to, exit codes
// carry their defaults, and a schema is the name its module exports it under. A header recording aliases and defaults
// as written would change meaning whenever `project.yaml` or sail's defaults change.
import { isAbsolute, relative, sep } from 'node:path';
import { exitCodeMap } from '../kinds/script';
import type { Intake } from '../sdk/intake';
import {
  type Budget,
  EFFORTS,
  type Effort,
  MEMORY_NAME,
  type Permissions,
  type ScriptStep,
  type StageDefinition,
  type Step,
  SYSTEM_MODES,
  type SystemMode,
} from '../sdk/steps';
import { aliasOf, type ModelPrice, type ProjectConfig, settingsOf, targetsOf } from './config';
import type { LoadedWorkflow } from './load-workflow';

/** One step of a multi-step stage or intake. */
export interface StepRosterEntry {
  step: string;
  kind: 'agent' | 'script';
  model?: string;
  /** The named harness the step's model alias names. Left out for the default harness. */
  harness?: string;
  /** The targets tried in order after a usage limit, left out when the alias has none. */
  backups?: { model: string; harness?: string }[];
  /** The model alias an agent step named, `default` when it named none. */
  alias?: string;
  /** An agent step's reasoning effort, the one it runs at: its own, else its model alias's. */
  effort?: Effort;
  /** What the step's model alias charges per million tokens, which a call on its first model is recorded at. */
  price?: ModelPrice;
  /** An agent step's system file, as declared, and the mode it runs in. */
  system?: { path: string; mode: SystemMode };
  /** An agent step's memory name, as declared. */
  memory?: string;
  output?: string;
  produces?: string[];
  network?: readonly string[];
  permissions?: Permissions;
  budget?: Budget;
  /** An agent step's own conventions, when it names them. */
  conventions?: string[];
}

/** A stage: a one-step agent or script recorded flat, or a stage of several steps. */
export interface RosterEntry {
  kind?: 'agent' | 'script';
  origin: string;
  model?: string;
  /** The named harness the step's model alias names. Left out for the default harness. */
  harness?: string;
  /** The targets tried in order after a usage limit, left out when the alias has none. */
  backups?: { model: string; harness?: string }[];
  /** The model alias an agent step named, `default` when it named none. */
  alias?: string;
  /** An agent step's reasoning effort, the one it runs at: its own, else its model alias's. */
  effort?: Effort;
  /** What the step's model alias charges per million tokens, which a call on its first model is recorded at. */
  price?: ModelPrice;
  /** An agent step's system file, as declared, and the mode it runs in. */
  system?: { path: string; mode: SystemMode };
  /** An agent step's memory name, as declared. */
  memory?: string;
  output?: string;
  produces?: string[];
  network?: readonly string[];
  permissions?: Permissions;
  exitCodes?: { passed?: readonly number[]; failed?: readonly number[]; error?: readonly number[] };
  budget?: Budget;
  /** An agent step's own conventions, when it names them. */
  conventions?: string[];
  steps?: StepRosterEntry[];
}

export type IntakeEntry = RosterEntry & { name: string };

export interface Roster {
  intake: IntakeEntry;
  /** By stage name, sorted. */
  stages: Record<string, RosterEntry>;
}

/** `repo:` and the POSIX path of `path` relative to `base`, the directory holding `.sail/`. */
export function origin(base: string, path: string): string {
  return `repo:${relative(base, path).split(sep).join('/')}`;
}

/** Finds the name a schema is exported under. */
type Namer = (schema: unknown) => string | undefined;

/** The first name any of `modules` exports `schema` under, in order. */
function namer(modules: Iterable<Record<string, unknown>>): Namer {
  const searched = [...modules];
  return (schema) => {
    for (const module of searched) {
      for (const [name, value] of Object.entries(module)) if (value === schema) return name;
    }
    return undefined;
  };
}

/** `{ [key]: value }`, or nothing when `value` is undefined or an empty list: the header leaves those out. */
function field<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  if (value === undefined || (Array.isArray(value) && value.length === 0)) return {};
  return { [key]: value } as { [P in K]: V };
}

/**
 * The agent steps of `definition` whose model alias `config.models` doesn't define, as one line each. `where` names the
 * definition, such as `stage 'spec'`.
 */
export function modelProblemsOf(where: string, definition: StageDefinition | Intake, config: ProjectConfig): string[] {
  const steps: readonly Step[] =
    definition.kind === 'agent' || definition.kind === 'script' ? [definition] : (definition.steps ?? []);
  return steps.flatMap((step) => {
    if (step.kind !== 'agent') return [];
    const at = steps.length > 1 ? `${where} step '${step.name}'` : where;
    const alias = step.model ?? 'default';
    if (Object.hasOwn(config.models, alias)) return [];
    return step.model === undefined
      ? [`${at} has an agent step with no model, and .sail/project.yaml's models defines no 'default'`]
      : [`${at} names the model alias '${alias}', which .sail/project.yaml's models doesn't define`];
  });
}

/**
 * The agent steps of `loaded` whose model alias `config.models` doesn't define, as one line each: the intake first, then
 * the stages by name.
 */
export function modelProblems(loaded: LoadedWorkflow, config: ProjectConfig): string[] {
  const { definition } = loaded.intake;
  const stages = [...loaded.stages].sort((a, b) => (a.definition.name < b.definition.name ? -1 : 1));
  return [
    ...modelProblemsOf(`intake '${definition.name}'`, definition, config),
    ...stages.flatMap((stage) => modelProblemsOf(`stage '${stage.definition.name}'`, stage.definition, config)),
  ];
}

/** The agent steps of `definition` whose `effort` is none of the five levels, as one line each. */
export function effortProblemsOf(where: string, definition: StageDefinition | Intake): string[] {
  const steps: readonly Step[] =
    definition.kind === 'agent' || definition.kind === 'script' ? [definition] : (definition.steps ?? []);
  return steps.flatMap((step) => {
    if (step.kind !== 'agent' || step.effort === undefined || EFFORTS.includes(step.effort)) return [];
    const at = steps.length > 1 ? `${where} step '${step.name}'` : where;
    return [`${at} sets effort '${String(step.effort)}', which is not one of ${EFFORTS.join(', ')}`];
  });
}

/** The agent steps of `loaded` whose `effort` is none of the five levels: the intake first, then the stages by name. */
export function effortProblems(loaded: LoadedWorkflow): string[] {
  const { definition } = loaded.intake;
  const stages = [...loaded.stages].sort((a, b) => (a.definition.name < b.definition.name ? -1 : 1));
  return [
    ...effortProblemsOf(`intake '${definition.name}'`, definition),
    ...stages.flatMap((stage) => effortProblemsOf(`stage '${stage.definition.name}'`, stage.definition)),
  ];
}

/** The agent steps of `definition` whose `system` or `systemMode` is malformed, as one line each. */
export function systemProblemsOf(where: string, definition: StageDefinition | Intake): string[] {
  const steps: readonly Step[] =
    definition.kind === 'agent' || definition.kind === 'script' ? [definition] : (definition.steps ?? []);
  return steps.flatMap((step) => {
    if (step.kind !== 'agent') return [];
    const at = steps.length > 1 ? `${where} step '${step.name}'` : where;
    const { system, systemMode } = step;
    const found: string[] = [];
    if (system !== undefined && (typeof system !== 'string' || system === '')) {
      found.push(`${at} sets system '${String(system)}', which is not a non-empty path`);
    } else if (system !== undefined && isAbsolute(system)) {
      found.push(`${at} sets system '${system}', which is absolute: name a path relative to the stage`);
    }
    if (systemMode !== undefined && !SYSTEM_MODES.includes(systemMode)) {
      found.push(`${at} sets systemMode '${String(systemMode)}', which is not one of ${SYSTEM_MODES.join(', ')}`);
    } else if (systemMode !== undefined && system === undefined) {
      found.push(`${at} sets systemMode '${systemMode}' with no system`);
    }
    return found;
  });
}

/** The agent steps of `loaded` whose system option is malformed: the intake first, then the stages by name. */
export function systemProblems(loaded: LoadedWorkflow): string[] {
  const { definition } = loaded.intake;
  const stages = [...loaded.stages].sort((a, b) => (a.definition.name < b.definition.name ? -1 : 1));
  return [
    ...systemProblemsOf(`intake '${definition.name}'`, definition),
    ...stages.flatMap((stage) => systemProblemsOf(`stage '${stage.definition.name}'`, stage.definition)),
  ];
}

/** The agent steps of `definition` whose `memory` is no lowercase name of letters, digits and hyphens, as one line each. */
export function memoryProblemsOf(where: string, definition: StageDefinition | Intake): string[] {
  const steps: readonly Step[] =
    definition.kind === 'agent' || definition.kind === 'script' ? [definition] : (definition.steps ?? []);
  return steps.flatMap((step) => {
    if (step.kind !== 'agent' || step.memory === undefined) return [];
    if (typeof step.memory === 'string' && MEMORY_NAME.test(step.memory)) return [];
    const at = steps.length > 1 ? `${where} step '${step.name}'` : where;
    return [`${at} sets memory '${String(step.memory)}', which is not a lowercase name of letters, digits and hyphens`];
  });
}

/** The agent steps of `loaded` whose memory is malformed: the intake first, then the stages by name. */
export function memoryProblems(loaded: LoadedWorkflow): string[] {
  const { definition } = loaded.intake;
  const stages = [...loaded.stages].sort((a, b) => (a.definition.name < b.definition.name ? -1 : 1));
  return [
    ...memoryProblemsOf(`intake '${definition.name}'`, definition),
    ...stages.flatMap((stage) => memoryProblemsOf(`stage '${stage.definition.name}'`, stage.definition)),
  ];
}

/** The named harnesses the agent steps of `loaded` reach through their model aliases: sorted, each once. */
export function harnessesReached(loaded: LoadedWorkflow, config: ProjectConfig): string[] {
  const definitions = [loaded.intake.definition, ...loaded.stages.map((stage) => stage.definition)];
  const names = definitions.flatMap((definition) => {
    const steps: readonly Step[] =
      definition.kind === 'agent' || definition.kind === 'script' ? [definition] : (definition.steps ?? []);
    return steps.flatMap((step) => {
      if (step.kind !== 'agent') return [];
      return (targetsOf(config, step.model ?? 'default') ?? []).flatMap(({ harness }) =>
        harness === undefined ? [] : [harness],
      );
    });
  });
  return [...new Set(names)].sort();
}

/** A step's own fields, as a multi-step entry records them. `produces` may add files its stage or intake declares. */
function stepFields(
  step: Step,
  config: ProjectConfig,
  name: Namer,
  produces = Object.keys(step.produces),
): Omit<StepRosterEntry, 'step'> {
  const own = { ...field('output', name(step.output)), ...field('produces', produces) };
  if (step.kind === 'agent') {
    const { model, harness } = aliasOf(config, step.model ?? 'default') ?? {};
    const settings = settingsOf(config, step.model ?? 'default');
    const backups = (targetsOf(config, step.model ?? 'default') ?? []).slice(1);
    // An empty list is recorded: it appends none, where a step that names none gets the project's.
    const conventions = step.conventions === undefined ? {} : { conventions: [...step.conventions] };
    return {
      kind: 'agent',
      alias: step.model ?? 'default',
      ...field('model', model),
      ...field('harness', harness),
      ...field('backups', backups),
      ...field('effort', step.effort ?? settings.effort),
      ...field('price', settings.price),
      ...(step.system === undefined ? {} : { system: { path: step.system, mode: step.systemMode ?? 'append' } }),
      ...(step.memory === undefined ? {} : { memory: step.memory }),
      ...own,
      permissions: step.permissions,
      budget: step.budget,
      ...conventions,
    };
  }
  const network = step.network === 'none' ? [] : step.network;
  return { kind: 'script', ...own, ...(network === undefined ? {} : { network }) };
}

/** A script's exit codes with sail's defaults applied. `error` has no default, so it is recorded only when declared. */
function exitCodes(step: ScriptStep): NonNullable<RosterEntry['exitCodes']> {
  const { passed, failed, error } = exitCodeMap(step);
  return { passed, failed, ...(step.exitCodes?.error === undefined ? {} : { error }) };
}

/** A step recorded flat, as a one-step agent or script, with its origin after its kind. */
function flat(step: Step, origin: string, config: ProjectConfig, name: Namer, produces?: string[]): RosterEntry {
  const { kind, ...fields } = stepFields(step, config, name, produces);
  return { kind, origin, ...fields, ...(step.kind === 'script' ? { exitCodes: exitCodes(step) } : {}) };
}

/**
 * A definition's entry. A stage or intake of one step is recorded flat, like that step, because `sail.run.v1` requires
 * at least two `steps`. An intake without steps records only its output and files.
 */
function entry(definition: StageDefinition | Intake, origin: string, config: ProjectConfig, name: Namer): RosterEntry {
  if (definition.kind === 'agent' || definition.kind === 'script') return flat(definition, origin, config, name);
  const produces = Object.keys(definition.produces);
  const [only, ...more] = definition.steps ?? [];
  if (only !== undefined && more.length === 0) {
    return flat(only, origin, config, name, [...new Set([...Object.keys(only.produces), ...produces])]);
  }
  const steps = (definition.steps ?? []).map((step) => ({ step: step.name, ...stepFields(step, config, name) }));
  return {
    origin,
    ...field('output', name(definition.output)),
    ...field('produces', produces),
    ...field('steps', steps),
  };
}

/**
 * The roster of `loaded`, with `base` the directory holding `.sail/`: one entry per stage the workflow reaches, keyed by
 * name, and the intake. A built-in intake's origin is `builtin`. A schema is named by the definition's own module first,
 * then by any module in the workflow's import graph, and its `output` is left out when none exports it.
 */
export function buildRoster(loaded: LoadedWorkflow, config: ProjectConfig, base: string): Roster {
  const pkg = loaded.package;
  /** `package:<name>/<path>` for a folder of the workflow package, else `repo:<path>`. */
  const originOf = (path: string): string =>
    pkg !== undefined && path.startsWith(`${pkg.dir}${sep}`)
      ? `package:${pkg.name}/${relative(pkg.dir, path).split(sep).join('/')}`
      : origin(base, path);
  const graph = [...loaded.modules.values()];
  const stages = Object.fromEntries(
    loaded.stages.map((stage) => [
      stage.definition.name,
      entry(stage.definition, originOf(stage.dir), config, namer([stage.module, ...graph])),
    ]),
  );
  const { definition, path, module } = loaded.intake;
  const intakeOrigin = path === undefined ? 'builtin' : originOf(path);
  return {
    intake: { name: definition.name, ...entry(definition, intakeOrigin, config, namer([module, ...graph])) },
    stages,
  };
}
