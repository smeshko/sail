// The arguments every builder of this package takes, and sail's own values for them. A builder is a function that
// returns a workflow or a stage; a repository passes only what differs from sail's. Each default reproduces what sail's
// own workflows did before they were builders, and a run on the defaults calls exactly the stages, with exactly the
// bindings and options, those workflows called.
import type { Run, StageDefinition } from 'sail';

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
}

/** `BuilderArguments` with every field filled, and the label a workflow of `name` carries. */
export interface BuilderSettings {
  readonly labelSuffix: string;
  /** Each label role's label, the suffix added. */
  readonly labels: Readonly<Record<LabelRole, string>>;
  readonly conventions: string;
  readonly stages: { readonly before: ExtraStages; readonly after: ExtraStages };
  readonly gate: string;
  /** `name`, with the suffix after a dash when there is one. */
  label(name: string): string;
  /** Whether every argument is sail's own: a builder then wraps nothing. */
  readonly defaults: boolean;
}

export const SAIL_BUILDER_DEFAULTS = {
  labelSuffix: '',
  conventions: 'AGENTS.md',
  stages: { before: {}, after: {} },
  gate: 'bun run gate',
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
  const extra = Object.keys(before).length > 0 || Object.keys(after).length > 0;
  return {
    labelSuffix,
    labels,
    conventions,
    stages: { before, after },
    gate,
    label,
    defaults: !extra && conventions === SAIL_BUILDER_DEFAULTS.conventions && gate === SAIL_BUILDER_DEFAULTS.gate,
  };
}

/** The labels by role when any of them is not the role's own name, as a stage that puts them on is bound them. */
export function customLabels(settings: BuilderSettings): Readonly<Record<LabelRole, string>> | undefined {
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
 * extra stages named for its stage before and after it, an agent stage's call names the conventions file, and a call
 * of a stage named `validate` binds the gate command as `gate`. The stage is found by its name, not imported here, so a
 * workflow's roster holds only the stages it imports itself.
 */
// biome-ignore lint/suspicious/noExplicitAny: a builder's run is any workflow's.
export function builderRun<R extends Run<any, any, any>>(run: R, settings: BuilderSettings): R {
  if (settings.defaults) return run;
  const extras = async (side: ExtraStages, definition: StageDefinition) => {
    for (const extra of side[definition.name] ?? []) await run.stage(extra);
  };
  /** A call's arguments after its stage, the gate and the conventions added where they apply. */
  const adjusted = (definition: StageDefinition, rest: readonly unknown[]): unknown[] => {
    const [bindings, options] = rest as [Record<string, unknown> | undefined, Record<string, unknown> | undefined];
    const gate = definition.name === 'validate' && settings.gate !== SAIL_BUILDER_DEFAULTS.gate;
    const named = hasAgent(definition) && settings.conventions !== SAIL_BUILDER_DEFAULTS.conventions;
    if (!gate && !named) return [...rest];
    return [
      gate ? { ...bindings, gate: settings.gate } : (bindings ?? {}),
      ...(named ? [{ ...options, conventions: [settings.conventions] }] : options === undefined ? [] : [options]),
    ];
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
