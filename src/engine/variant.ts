// A comparison's variant (CONTEXT.md, Variant): what side B changes of an agent step. `--variant model=fast,effort=low,
// tools=+WebFetch,prompt=./variant.md` is parsed into a Variant, checked against the step and the config, and applied.
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { type AgentStep, EFFORTS, type Effort } from '../sdk/steps';
import type { ProjectConfig } from './config';

export interface Variant {
  model?: string;
  effort?: Effort;
  tools?: { add: string[]; remove: string[] };
  /** The absolute path of the file that replaces the step's prompt. */
  prompt?: string;
}

const KEYS = ['model', 'effort', 'tools', 'prompt'] as const;

/** The variant `text` names, or why it is refused. `prompt` resolves against `cwd`. */
export function parseVariant(text: string, cwd: string): Variant | { refused: string } {
  const variant: Variant = {};
  if (text.trim() === '') return { refused: 'the variant is empty: give model=, effort=, tools= or prompt=' };
  for (const part of text.split(',')) {
    const eq = part.indexOf('=');
    const key = eq === -1 ? part : part.slice(0, eq);
    const value = eq === -1 ? '' : part.slice(eq + 1);
    if (!(KEYS as readonly string[]).includes(key)) {
      return { refused: `variant part '${part}' is not key=value with a key of ${KEYS.join(', ')}` };
    }
    if (value === '') return { refused: `variant part '${part}' has no value` };
    if (key === 'tools') {
      if (value[0] !== '+' && value[0] !== '-') {
        return { refused: `variant part '${part}' must be tools=+Name or tools=-Name` };
      }
      if (value.length === 1) return { refused: `variant part '${part}' names no tool` };
      const tools = variant.tools ?? { add: [], remove: [] };
      (value[0] === '+' ? tools.add : tools.remove).push(value.slice(1));
      variant.tools = tools;
      continue;
    }
    if (variant[key as 'model' | 'effort' | 'prompt'] !== undefined) {
      return { refused: `variant part '${part}' repeats ${key}` };
    }
    if (key === 'model') variant.model = value;
    else if (key === 'effort') variant.effort = value as Effort;
    else variant.prompt = resolve(cwd, value);
  }
  return variant;
}

/** Every reason `variant` can't be applied to `step` under `config`, one line each. */
export function variantProblems(variant: Variant, step: AgentStep, config: ProjectConfig): string[] {
  const problems: string[] = [];
  if (variant.model !== undefined && !Object.hasOwn(config.models, variant.model)) {
    problems.push(
      `the variant names the model alias '${variant.model}', which .sail/project.yaml's models doesn't define`,
    );
  }
  if (variant.effort !== undefined && !EFFORTS.includes(variant.effort)) {
    problems.push(`the variant's effort '${variant.effort}' is not one of ${EFFORTS.join(', ')}`);
  }
  const listed = step.permissions.tools ?? [];
  for (const name of variant.tools?.remove ?? []) {
    if (['Bash', 'Write', 'Edit'].includes(name)) {
      problems.push(
        `tools=-${name}: ${name} is not in the step's tools; commands and writes are governed by the step's commands and write`,
      );
    } else if (!listed.includes(name)) {
      problems.push(`tools=-${name}: the step's tools are ${listed.length === 0 ? 'none' : listed.join(', ')}`);
    }
  }
  for (const name of variant.tools?.add ?? []) {
    if (listed.includes(name)) problems.push(`tools=+${name}: the step's tools already list it`);
  }
  if (variant.prompt !== undefined) {
    let regular = false;
    try {
      regular = statSync(variant.prompt).isFile();
    } catch {
      regular = false;
    }
    if (!regular) problems.push(`the variant's prompt ${variant.prompt} is not a file`);
  }
  return problems;
}

/** `step` with the variant applied; `promptFile` is the absolute path side B's prompt is read from. */
export function applyVariant(step: AgentStep, variant: Variant, promptFile?: string): AgentStep {
  const remove = new Set(variant.tools?.remove ?? []);
  const tools =
    variant.tools === undefined
      ? step.permissions.tools
      : [...(step.permissions.tools ?? []).filter((t) => !remove.has(t)), ...variant.tools.add];
  return {
    ...step,
    ...(variant.model === undefined ? {} : { model: variant.model }),
    ...(variant.effort === undefined ? {} : { effort: variant.effort }),
    ...(promptFile === undefined ? {} : { prompt: promptFile }),
    permissions: { ...step.permissions, ...(tools === undefined ? {} : { tools }) },
  };
}

/** The canonical text of a variant, as the listing prints it: `model=fast,effort=low`. */
export function formatVariant(variant: Variant): string {
  const parts: string[] = [];
  if (variant.model !== undefined) parts.push(`model=${variant.model}`);
  if (variant.effort !== undefined) parts.push(`effort=${variant.effort}`);
  for (const name of variant.tools?.add ?? []) parts.push(`tools=+${name}`);
  for (const name of variant.tools?.remove ?? []) parts.push(`tools=-${name}`);
  if (variant.prompt !== undefined) parts.push(`prompt=${variant.prompt}`);
  return parts.join(',');
}
