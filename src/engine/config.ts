// A repository's config, `.sail/project.yaml`, read once it validates against `sail.project.v1` and its `sail` range
// holds for the running sail. Phase 5.2 adds adapter loading and the credential preflight.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import pkg from '../../package.json' with { type: 'json' };
import type { Effort } from '../sdk/steps';
import type { Grade } from './model-grades';
import { projectIssues } from './sail-dir';
import type { SchemaIssue } from './schemas';

/** The outside systems a run talks to, one adapter each. */
export const PORTS = ['ticketSource', 'codeHost', 'harness', 'workspace'] as const;
/** The ports every run resolves. */
export type RunPort = (typeof PORTS)[number];
/** The ports `project.yaml` may leave out, resolved only when something asks for them. */
export const OPTIONAL_PORTS = ['jev'] as const;
export type Port = RunPort | (typeof OPTIONAL_PORTS)[number];

/** An adapter by name for a built-in, or by module path for the repository's own, with its options beside it. */
export interface AdapterConfig {
  use: string;
  readonly [option: string]: unknown;
}

/** sail's own designation label: what `sail.project.v1`'s `label` falls back to when `project.yaml` sets none. */
export const DEFAULT_LABEL = 'sail';

/** A backup: a model id on the default harness, or a model id on the harness `adapters.harnesses` names. */
export type ModelBackup = string | { harness: string; model: string };

/**
 * A model id on the default harness, or a model id on the harness `adapters.harnesses` names, with the backups a call
 * is retried on, in order, when it hits the usage limit.
 */
export type ModelAlias = string | ({ model: string; harness?: string; backups?: ModelBackup[] } & ModelSettings);

/** What an alias's tokens cost, in dollars per million tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** The optional settings of an alias's object form. */
export interface ModelSettings {
  /** The default effort of an agent step on the alias. */
  effort?: Effort;
  /** Replaces the harness's figure for a call on the alias's first model. */
  price?: ModelPrice;
  /** The alias's tier-list grade; orders `sail models`. */
  rank?: Grade;
  note?: string;
}

/** The settings `alias` carries: empty for a string alias or one `models` doesn't define. */
export function settingsOf(config: Pick<ProjectConfig, 'models'>, alias: string): ModelSettings {
  if (!Object.hasOwn(config.models, alias)) return {};
  const value = config.models[alias] as ModelAlias;
  if (typeof value === 'string') return {};
  const { effort, price, rank, note } = value;
  return {
    ...(effort !== undefined && { effort }),
    ...(price !== undefined && { price }),
    ...(rank !== undefined && { rank }),
    ...(note !== undefined && { note }),
  };
}

/** One model a call may run on: its id, and its named harness when it has one. */
export interface ModelTarget {
  model: string;
  harness?: string;
}

/** The alias's targets in order: its first model, then each backup. Undefined when `models` doesn't define it. */
export function targetsOf(config: Pick<ProjectConfig, 'models'>, alias: string): ModelTarget[] | undefined {
  if (!Object.hasOwn(config.models, alias)) return undefined;
  const value = config.models[alias] as ModelAlias;
  if (typeof value === 'string') return [{ model: value }];
  const first: ModelTarget = { model: value.model };
  if (value.harness !== undefined) first.harness = value.harness;
  const backups = (value.backups ?? []).map((b): ModelTarget => (typeof b === 'string' ? { model: b } : { ...b }));
  return [first, ...backups];
}

/** The model id `alias` names, and its named harness when it has one. Undefined when `models` doesn't define it. */
export function aliasOf(config: Pick<ProjectConfig, 'models'>, alias: string): ModelTarget | undefined {
  return targetsOf(config, alias)?.[0];
}

export interface ProjectConfig {
  name: string;
  /** The sail versions the repository accepts, as a semver range. */
  sail: string;
  /** The designation label. `DEFAULT_LABEL` applies when it is left out. */
  label?: string;
  defaultWorkflow?: string;
  /** What a run's branch starts with. `DEFAULT_BRANCH_PREFIX` applies when it is left out. */
  branchPrefix?: string;
  adapters: Record<RunPort, AdapterConfig> & {
    /** The Jev adapter, which only `sail port jev` resolves. */
    jev?: AdapterConfig;
    /** The named harnesses, which a model alias may name. A run preflights each only when it reaches it. */
    harnesses?: Record<string, AdapterConfig>;
  };
  /** Model aliases: alias → model id, or the model id on a named harness. Empty when `project.yaml` has none. */
  models: Record<string, ModelAlias>;
  /** Empty when `project.yaml` has none. */
  budgets: { run?: { maxUsd?: number; maxMinutes?: number } };
  /**
   * The convention files appended to every agent prompt, each relative to the repository's root. Left out, `AGENTS.md`
   * and `CLAUDE.md` are appended where they exist. An empty list appends none.
   */
  conventions?: string[];
  /** A directory on the machine laid out like a `.sail/`, and the exact version its `package.json` must hold. */
  workflowPackage?: { path: string; version: string };
  /**
   * The keychain item each named credential variable is read from when the environment leaves it unset, over the fixed
   * credential sources: `LINEAR_API_KEY: { keychain: linear-api-key-web }` gives this repository a Linear key of its own.
   */
  credentials?: Record<string, { keychain: string }>;
}

/** `project.yaml` as written, where `models` and `budgets` may be left out. */
type AsWritten = Omit<ProjectConfig, 'models' | 'budgets'> & Partial<Pick<ProjectConfig, 'models' | 'budgets'>>;

// The grammar leaves out the forms `Bun.semver` reads differently from npm:
// - A number of 2^64 or more matches every version, so a number has at most 15 digits, which is within npm's bound too.
// - `>x` and `<*` match every version where npm matches none, and `^x` and `~*` miss versions npm matches. So these
//   four operators take a version that starts with a number.
// - A number after a wildcard, as in `1.x.3`, which npm ignores, breaks a hyphen range. So a wildcard ends a version.
// - A version with no operator, or with `=`, after another comparator in its set starts an alternative: `>=5.0.0 0.x`
//   holds for 0.1.0. So such a version may only come first.
const NUMBER = String.raw`\d{1,15}`;
const WILDCARDS = String.raw`\.[x*](?:\.[x*])?`;
const NUMBERED = String.raw`(?:${NUMBER}(?:${WILDCARDS}|\.${NUMBER}(?:\.[x*]|\.${NUMBER}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)?)?)`;
const VERSION = `(?:[x*]|${NUMBERED})`;
/** A comparator with an operator other than `=`. */
const BOUND = `(?:(?:>=|<=)${VERSION}|(?:\\^|~|>|<)${NUMBERED})`;
const COMPARATOR_SET = `(?:${VERSION} +- +${VERSION}|(?:=?${VERSION}|${BOUND})(?: +${BOUND})*)`;
const RANGE = new RegExp(`^ *${COMPARATOR_SET}(?: *\\|\\| *${COMPARATOR_SET})* *$`);

/**
 * The issue a `sail` range raises against the running version, or undefined when it holds. `Bun.semver` reads a range
 * it can't parse as matching everything, so the grammar is checked first.
 */
export function rangeIssue(range: string, version: string): SchemaIssue | undefined {
  if (!RANGE.test(range)) return { path: '/sail', message: `is '${range}', which is not a version range` };
  if (!Bun.semver.satisfies(version, range)) {
    return { path: '/sail', message: `is '${range}', which sail ${version} doesn't satisfy` };
  }
  return undefined;
}

/**
 * Reads `<sailDir>/project.yaml`, or gives every way it is missing, breaks `sail.project.v1` or asks for a sail the
 * running one isn't. The caller sets each issue's `file`, relative to where the user ran the command.
 */
export function readConfig(sailDir: string, version: string = pkg.version): ProjectConfig | { issues: SchemaIssue[] } {
  const issues = projectIssues(sailDir);
  if (issues.length > 0) return { issues };
  const data = Bun.YAML.parse(readFileSync(join(sailDir, 'project.yaml'), 'utf8')) as AsWritten;
  const range = rangeIssue(data.sail, version);
  if (range) return { issues: [range] };
  const config = { ...data, models: data.models ?? {}, budgets: data.budgets ?? {} };
  const undefinedHarness = Object.keys(config.models).flatMap((alias): SchemaIssue[] =>
    (targetsOf(config, alias) ?? []).flatMap(({ harness }, index): SchemaIssue[] => {
      if (harness === undefined || Object.hasOwn(config.adapters.harnesses ?? {}, harness)) return [];
      return [
        {
          path: index === 0 ? `/models/${alias}/harness` : `/models/${alias}/backups/${index - 1}/harness`,
          message: `names the harness '${harness}', which adapters.harnesses doesn't define`,
        },
      ];
    }),
  );
  return undefinedHarness.length > 0 ? { issues: undefinedHarness } : config;
}
