// The arguments every builder of this package takes, and sail's own values for them. A builder is a function that
// returns a workflow or a stage; a repository passes only what differs from sail's. Each default reproduces what sail's
// own workflows did before they were builders, and a run on the defaults calls exactly the stages, with exactly the
// bindings and options, those workflows called.
import { type Run, type StageDefinition, z } from 'sail';

/** Extra stages a builder calls, by the name of the step of the workflow they go before or after. */
export type ExtraStages = Readonly<Record<string, readonly StageDefinition[]>>;

/** The labels the workflows put on, take off and watch for, each by its role, which is sail's own name for it. */
export const LABEL_ROLES = [
  'factory',
  'groom',
  'chore',
  'hotfix',
  'review-light',
  'planned',
  'manual',
  'open-questions',
  'groomed',
  'needs-human',
  'respond',
] as const;
export type LabelRole = (typeof LABEL_ROLES)[number];

export interface BuilderArguments {
  /** Added to every label: `'web'` makes `factory` `factory-web`. None by default. */
  readonly labelSuffix?: string;
  /** The labels by role, before the suffix: the role's own name by default, so `factory` is `factory`. */
  readonly labels?: Readonly<Partial<Record<LabelRole, string>>>;
  /**
   * The conventions file the builder's agent calls are given, in place of the config's list and each stage's own.
   * `AGENTS.md` by default, which leaves the config's list and the stages' own as they are.
   */
  readonly conventions?: string;
  /** Extra stages called before and after each named step. Each takes no binding it needs. None by default. */
  readonly stages?: { readonly before?: ExtraStages; readonly after?: ExtraStages };
  /**
   * The command the validate stage runs as the gate, in the workspace, by `sh -c`. `bun run gate` by default, which
   * validate runs on the change since the last validated commit and reads Bun's test output from; another command's
   * output it only shows.
   */
  readonly gate?: string;
  /**
   * The tracker's key prefix: committed text names only the repository's own `<prefix>-<n>` tickets, a rule the prompts
   * and the leak check's findings state. `ADW` by default; `null` drops the rule.
   */
  readonly tracker?: string | null;
  /**
   * The paths a hotfix may not change, each with why, which hotfix's ship criteria and review-light's hotfix check
   * refuse. sail's list, `EXCLUDED` in lib/ship-criteria.mjs, by default.
   */
  readonly shipExcluded?: readonly ExcludedPath[];
  /**
   * The branch pull requests go into and a run's branch is compared with: the one opened, synced, validated against
   * and kept past, and the one the prompts name. `staging` by default.
   */
  readonly base?: string;
  /**
   * The command patterns an agent may run though the permission profiles deny them, such as
   * `['npm test *', 'npm run test *']`: every call of an agent stage allows them (`allow`), and nothing else that
   * `lib/permissions.ts` denies. None by default.
   */
  readonly testCommands?: readonly string[];
  /**
   * Command patterns no agent may run, beyond what `lib/permissions.ts` denies, such as `scripts/deploy.sh *`: every
   * call of an agent stage denies them (`deny`). A test command that matches one still takes it back out. None by default.
   */
  readonly deny?: readonly string[];
}

/** A path a hotfix may not change: a folder when it ends in `/`, and the sentence that says why. */
export interface ExcludedPath {
  readonly path: string;
  readonly why: string;
}

/**
 * What a prompt is told of a repository that is not sail: its gate command, its conventions file and its tracker's key
 * prefix. An agent stage declares it as an optional `repository` binding, and its prompt speaks of sail's own tooling
 * (`bun run gate`, its test layout and demo harness, `AGENTS.md`, `ADW-<n>`) only when it is left unbound.
 */
export const Repository = z.object({
  gate: z.string(),
  conventions: z.string(),
  tracker: z.string().nullable(),
});

/** `BuilderArguments` with every field filled, and the label a workflow of `name` carries. */
export interface BuilderSettings {
  readonly labelSuffix: string;
  /** Each label role's label, the suffix added. */
  readonly labels: Readonly<Record<LabelRole, string>>;
  readonly conventions: string;
  readonly stages: { readonly before: ExtraStages; readonly after: ExtraStages };
  readonly gate: string;
  readonly tracker: string | null;
  readonly shipExcluded: readonly ExcludedPath[] | undefined;
  readonly base: string;
  readonly testCommands: readonly string[];
  readonly deny: readonly string[];
  /** Whether the gate, the conventions file and the tracker are sail's: the prompts then speak of sail's own tooling. */
  readonly sail: boolean;
  /** `name`, with the suffix after a dash when there is one. */
  label(name: string): string;
  /**
   * Whether the builder's run is sail's own: no extra stage, sail's conventions file, and nothing `bindings()` names. A
   * builder then wraps nothing: no label suffix, and no label renamed.
   */
  readonly defaults: boolean;
}

export const SAIL_BUILDER_DEFAULTS = {
  labelSuffix: '',
  conventions: 'AGENTS.md',
  stages: { before: {}, after: {} },
  gate: 'bun run gate',
  tracker: 'ADW',
  base: 'staging',
  testCommands: [],
  deny: [],
} as const;

/** `args` over sail's defaults. */
export function builderSettings(args: BuilderArguments = {}): BuilderSettings {
  const labelSuffix = args.labelSuffix ?? SAIL_BUILDER_DEFAULTS.labelSuffix;
  const label = (name: string) => (labelSuffix === '' ? name : `${name}-${labelSuffix}`);
  const labels = Object.fromEntries(LABEL_ROLES.map((role) => [role, label(args.labels?.[role] ?? role)])) as Record<
    LabelRole,
    string
  >;
  const conventions = args.conventions ?? SAIL_BUILDER_DEFAULTS.conventions;
  const before = args.stages?.before ?? SAIL_BUILDER_DEFAULTS.stages.before;
  const after = args.stages?.after ?? SAIL_BUILDER_DEFAULTS.stages.after;
  const gate = args.gate ?? SAIL_BUILDER_DEFAULTS.gate;
  const tracker = args.tracker === undefined ? SAIL_BUILDER_DEFAULTS.tracker : args.tracker;
  const base = args.base ?? SAIL_BUILDER_DEFAULTS.base;
  const testCommands = args.testCommands ?? SAIL_BUILDER_DEFAULTS.testCommands;
  const deny = args.deny ?? SAIL_BUILDER_DEFAULTS.deny;
  const extra = Object.keys(before).length > 0 || Object.keys(after).length > 0;
  const sail =
    gate === SAIL_BUILDER_DEFAULTS.gate &&
    conventions === SAIL_BUILDER_DEFAULTS.conventions &&
    tracker === SAIL_BUILDER_DEFAULTS.tracker;
  const settings = {
    labelSuffix,
    labels,
    conventions,
    stages: { before, after },
    gate,
    tracker,
    shipExcluded: args.shipExcluded,
    base,
    testCommands,
    deny,
    sail,
    label,
  };
  const allows = testCommands.length > 0;
  const denies = deny.length > 0;
  return {
    ...settings,
    defaults: !extra && !allows && !denies && sail && Object.keys(bindings(settings)).length === 0,
  };
}

/**
 * The bindings a builder's run adds to every call of a stage that declares them, by binding name, each only when it is
 * not sail's: `gate` (validate), `repository` (the agent stages whose prompts name the gate, the conventions file or
 * the tracker), `needsHuman` (the stages that hand a ticket or pull request to a person), `labelRoles` (the stages that put
 * labels on by role), `shipExcluded` (the hotfix checks) and `baseBranch` (the stages that open, sync, compare with or
 * name the base branch). A call that binds one itself keeps its own.
 */
export function bindings(settings: Omit<BuilderSettings, 'defaults'>): Readonly<Record<string, unknown>> {
  const found: Record<string, unknown> = {};
  if (settings.gate !== SAIL_BUILDER_DEFAULTS.gate) found.gate = settings.gate;
  if (!settings.sail) {
    found.repository = { gate: settings.gate, conventions: settings.conventions, tracker: settings.tracker };
  }
  if (settings.labels['needs-human'] !== 'needs-human') found.needsHuman = settings.labels['needs-human'];
  const named = customLabels(settings);
  if (named !== undefined) found.labelRoles = named;
  if (settings.shipExcluded !== undefined) found.shipExcluded = settings.shipExcluded;
  if (settings.base !== SAIL_BUILDER_DEFAULTS.base) found.baseBranch = settings.base;
  return found;
}

/** The labels by role when any of them is not the role's own name, as a stage that puts them on is bound them. */
export function customLabels(
  settings: Pick<BuilderSettings, 'labels'>,
): Readonly<Record<LabelRole, string>> | undefined {
  return LABEL_ROLES.every((role) => settings.labels[role] === role) ? undefined : settings.labels;
}

/** The workflow options a builder adds: the conventions file its calls name, declared when it isn't sail's. */
export function workflowConventions(settings: BuilderSettings): { conventions?: readonly string[] } {
  return settings.conventions === SAIL_BUILDER_DEFAULTS.conventions ? {} : { conventions: [settings.conventions] };
}

/** Whether a stage runs an agent step, the only kind a call's `conventions` reaches. */
function hasAgent(definition: StageDefinition): boolean {
  return (
    definition.kind === 'agent' || (definition.kind === 'stage' && definition.steps.some((s) => s.kind === 'agent'))
  );
}

type Call = readonly [StageDefinition, ...unknown[]];

/**
 * `run`, as a builder's workflow calls it. With sail's own arguments it is `run` itself. Otherwise each call runs the
 * extra stages named for its stage before and after it, an agent stage's call names the conventions file, allows the
 * test commands and denies the denied ones, and a call of a stage that declares one of `bindings()` is bound it. The extra stages are found by
 * name, not imported here, so a workflow's roster holds only the stages it imports itself.
 */
// biome-ignore lint/suspicious/noExplicitAny: a builder's run is any workflow's.
export function builderRun<R extends Run<any, any, any>>(run: R, settings: BuilderSettings): R {
  if (settings.defaults) return run;
  const extras = async (side: ExtraStages, definition: StageDefinition) => {
    for (const extra of side[definition.name] ?? []) await run.stage(extra);
  };
  const added = bindings(settings);
  /** A call's arguments after its stage, the builder's bindings and the conventions added where they apply. */
  const adjusted = (definition: StageDefinition, rest: readonly unknown[]): unknown[] => {
    const [given, options] = rest as [Record<string, unknown> | undefined, Record<string, unknown> | undefined];
    const declared = definition.consumes ?? {};
    const bound = Object.fromEntries(
      Object.entries(added).filter(([name]) => name in declared && !(given !== undefined && name in given)),
    );
    const agentic = hasAgent(definition);
    const named = agentic && settings.conventions !== SAIL_BUILDER_DEFAULTS.conventions;
    const allows = agentic && settings.testCommands.length > 0;
    const denies = agentic && settings.deny.length > 0;
    const optioned = named || allows || denies;
    if (Object.keys(bound).length === 0 && !optioned) return [...rest];
    const extended = {
      ...options,
      ...(named ? { conventions: [settings.conventions] } : {}),
      ...(allows
        ? { allow: [...((options?.allow as readonly string[] | undefined) ?? []), ...settings.testCommands] }
        : {}),
      ...(denies ? { deny: [...((options?.deny as readonly string[] | undefined) ?? []), ...settings.deny] } : {}),
    };
    return [{ ...given, ...bound }, ...(optioned ? [extended] : options === undefined ? [] : [options])];
  };
  const stage = async (definition: StageDefinition, ...rest: unknown[]) => {
    await extras(settings.stages.before, definition);
    const result = await (run.stage as (...args: unknown[]) => Promise<unknown>)(
      definition,
      ...adjusted(definition, rest),
    );
    await extras(settings.stages.after, definition);
    return result;
  };
  const all = async (calls: readonly Call[]) => {
    for (const [definition] of calls) await extras(settings.stages.before, definition);
    const results = await (run.all as (calls: unknown) => Promise<unknown>)(
      calls.map(([definition, ...rest]) => [definition, ...adjusted(definition, rest)]),
    );
    for (const [definition] of calls) await extras(settings.stages.after, definition);
    return results;
  };
  return new Proxy(run, {
    get(target, property) {
      if (property === 'stage') return stage;
      if (property === 'all') return all;
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
