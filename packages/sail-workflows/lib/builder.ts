// The arguments every builder of this package takes, and sail's own values for them. A builder is a function that
// returns a workflow or a stage; a repository passes only what differs from sail's.
import type { StageDefinition } from 'sail';

/** Extra stages a builder calls, by the name of the step of the workflow they go before or after. */
export type ExtraStages = Readonly<Record<string, readonly StageDefinition[]>>;

export interface BuilderArguments {
  /** Added to the workflow's label: `'web'` makes `factory` `factory-web`. None by default. */
  readonly labelSuffix?: string;
  /** The conventions file the builder's agent calls are given. `AGENTS.md` by default. */
  readonly conventions?: string;
  /** Extra stages called before and after each named step. None by default. */
  readonly stages?: { readonly before?: ExtraStages; readonly after?: ExtraStages };
}

/** `BuilderArguments` with every field filled, and the label a workflow of `name` carries. */
export interface BuilderSettings {
  readonly labelSuffix: string;
  readonly conventions: string;
  readonly stages: { readonly before: ExtraStages; readonly after: ExtraStages };
  /** `name`, with the suffix after a dash when there is one. */
  label(name: string): string;
}

export const SAIL_BUILDER_DEFAULTS = {
  labelSuffix: '',
  conventions: 'AGENTS.md',
  stages: { before: {}, after: {} },
} as const;

/** `args` over sail's defaults. */
export function builderSettings(args: BuilderArguments = {}): BuilderSettings {
  const labelSuffix = args.labelSuffix ?? SAIL_BUILDER_DEFAULTS.labelSuffix;
  return {
    labelSuffix,
    conventions: args.conventions ?? SAIL_BUILDER_DEFAULTS.conventions,
    stages: {
      before: args.stages?.before ?? SAIL_BUILDER_DEFAULTS.stages.before,
      after: args.stages?.after ?? SAIL_BUILDER_DEFAULTS.stages.after,
    },
    label: (name) => (labelSuffix === '' ? name : `${name}-${labelSuffix}`),
  };
}
