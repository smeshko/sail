// The harness keys a watched workflow reaches, and the machine-wide usage-limit hold store, which lives in
// `src/engine/holds.ts` and is re-exported here. A usage limit belongs to an account, so one watcher reconciling it
// holds every watched workflow on the machine that reaches only held keys.
//
// The harness key of a call is its harness's adapter (`use`), for `pi` the provider of the model too, as in
// `pi:openai-codex` or `pi:github-copilot`, and for the fake harness its `account`, as in `fake:second`: the account a limit counts against.
// `harnessKeyOf` works it out from a run's header and roster, `harnessKeysOf` and `aliasKeysOf` from a loaded
// workflow's agent steps. An alias's targets are the ordered `{ key, model }` of one model alias: its first model's, then each backup's. A model key (`<harness key>:<model>`) holds only its model; a harness key holds all of its models. A call
// whose entry or model can't be found falls back to the default harness's key, so a hold is never lost.
import { type ProjectConfig, targetsOf } from '../engine/config';
import { type HoldTarget, harnessKey, keyOf } from '../engine/holds';
import type { LoadedWorkflow } from '../engine/load-workflow';
import type { RosterEntry } from '../engine/roster';
import type { RunHeader } from '../engine/run-header';
import type { Step } from '../sdk/steps';

export {
  activeHolds,
  type HoldTarget,
  holdsDir,
  type MachineHold,
  modelKey,
  readHold,
  releasedAt,
  releasedLine,
  releaseHold,
  targetHold,
  writeHold,
} from '../engine/holds';

/**
 * The harness key the suspended call `callKey` (`stage#call`, `stage#call/step` or `intake#call`) ran on, from the run
 * header's roster. The default harness's key when the roster can't tell.
 */
export function harnessKeyOf(
  header: Pick<RunHeader, 'adapters' | 'intake' | 'stages'>,
  callKey: string | undefined,
): string {
  const fallback = header.adapters.harness.use;
  if (callKey === undefined) return fallback;
  const [call = '', step] = callKey.split('/');
  const stageName = call.split('#')[0] ?? '';
  const entry: RosterEntry | undefined = stageName === 'intake' ? header.intake : header.stages[stageName];
  if (entry === undefined) return fallback;
  const own = step === undefined ? undefined : entry.steps?.find((each) => each.step === step);
  const source = own ?? entry;
  const use = source.harness === undefined ? fallback : (header.adapters.harnesses?.[source.harness]?.use ?? fallback);
  return keyOf(use, source.model);
}

/**
 * The targets of the model aliases the agent steps of `loaded` reach: per step, its alias's targets in order, each
 * harness key and model once. The lists are distinct and sorted.
 */
export function aliasKeysOf(
  loaded: LoadedWorkflow,
  config: Pick<ProjectConfig, 'models' | 'adapters'>,
): HoldTarget[][] {
  const definitions = [loaded.intake.definition, ...loaded.stages.map((stage) => stage.definition)];
  const aliases = definitions.flatMap((definition) => {
    const steps: readonly Step[] =
      definition.kind === 'agent' || definition.kind === 'script' ? [definition] : (definition.steps ?? []);
    return steps.flatMap((step) => {
      if (step.kind !== 'agent') return [];
      const targets = targetsOf(config, step.model ?? 'default') ?? [{ model: step.model ?? 'default' }];
      const each = targets.map((t) => ({ key: harnessKey(config.adapters, t.harness, t.model), model: t.model }));
      return [[...new Map(each.map((target) => [`${target.key}\n${target.model}`, target])).values()]];
    });
  });
  const stable = (list: HoldTarget[]) => list.map((target) => `${target.key}\n${target.model}`).join('\n\n');
  const distinct = new Map(aliases.map((list) => [stable(list), list]));
  return [...distinct.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, list]) => list);
}

/** The harness keys the agent steps of `loaded` reach, backups included: sorted, each once. */
export function harnessKeysOf(loaded: LoadedWorkflow, config: Pick<ProjectConfig, 'models' | 'adapters'>): string[] {
  return [
    ...new Set(
      aliasKeysOf(loaded, config)
        .flat()
        .map((target) => target.key),
    ),
  ].sort();
}
