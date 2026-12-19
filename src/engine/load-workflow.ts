// Loads the one workflow a run starts from: its code, the stages it reaches, its intake, and every `.sail/` file it
// imports. A workflow is a function, so the stages it will call can't be known without running it. What it imports can
// be known before the run, so its roster is the stages its imports reach (ADR-0021).
import { existsSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import type { Intake, StageDefinition, Workflow } from '../sdk/index';
import * as intakes from '../sdk/intakes';
import { workflowBudgetProblem } from './budget';
import { byFile, type DefinitionProblem, type Definitions, isStageDefinition, loadDefinitions } from './definitions';
import { type ImportGraph, importGraph } from './imports';
import { layoutProblems, reach } from './layout';
import { readSettings } from './settings';
import { registerWorkflowPackage, type WorkflowPackage } from './workflow-package';

export interface ReachedStage {
  definition: StageDefinition;
  /** The absolute stage folder. */
  dir: string;
  /** The namespace of its `stage.ts`. */
  module: Record<string, unknown>;
}

export interface LoadedIntake {
  definition: Intake;
  /** The absolute private `intake.ts`, or the absolute shared `intakes/<name>/` folder. Absent for a built-in. */
  path?: string;
  /** The namespace that exports it: `sail/intakes` for a built-in. */
  module: Record<string, unknown>;
}

export interface LoadedWorkflow {
  name: string;
  workflow: Workflow;
  /** The absolute workflow folder. */
  dir: string;
  /** Every file under `.sail/` in the workflow's import graph, `workflow.ts` included, absolute and sorted. */
  files: string[];
  /**
   * The namespace of each file in `files`, by file. A file the workflow only imports types from may be missing: it
   * doesn't run, so it may throw when imported.
   */
  modules: ReadonlyMap<string, Record<string, unknown>>;
  /** Sorted by name. */
  stages: ReachedStage[];
  intake: LoadedIntake;
  /** The checked `settings.json`, defaults applied. Absent when the workflow declares no settings. */
  settings?: Record<string, unknown>;
  /** The absolute `settings.json`, when the workflow has one. */
  settingsFile?: string;
  /** The workflow package the repository names, when it does. */
  package?: WorkflowPackage;
}

/** A workflow's name, as `project.yaml`'s `defaultWorkflow` takes it. It can't climb out of `workflows/`. */
const NAME = /^[a-z0-9][a-z0-9-]*$/;

/** `from` and every file it imports, transitively, sorted. */
function importedFrom(from: string, graph: ImportGraph): string[] {
  const files = new Set([from]);
  for (const file of files) for (const imported of graph.get(file) ?? []) files.add(imported);
  return [...files].sort();
}

/**
 * The workflow's intake: a built-in, compared by identity with `sail/intakes`' exports, or the one an `intake.ts` in
 * its import graph exports. Anything else is `undefined`.
 */
async function findIntake(
  intake: Intake,
  definitions: Definitions,
  files: ReadonlySet<string>,
): Promise<LoadedIntake | undefined> {
  const builtins: readonly unknown[] = Object.values(intakes);
  if (builtins.includes(intake)) return { definition: intake, module: { ...intakes } };
  for (const entry of definitions.intakes) {
    if (!files.has(entry.file)) continue;
    const module: Record<string, unknown> = await import(entry.file);
    if (!Object.values(module).includes(intake)) continue;
    // A private intake is its file, and a shared one is its folder, which may hold its scripts and prompts.
    return { definition: intake, path: entry.workflow === null ? dirname(entry.file) : entry.file, module };
  }
  return undefined;
}

/** `<sailDir>/workflows/<name>/workflow.ts`, or why there is none: a name that isn't one, or no such file. */
export function findWorkflowFile(sailDir: string, name: string): { file: string } | { refused: string } {
  if (!NAME.test(name)) return { refused: `'${name}' is not a workflow name: lowercase letters, digits and dashes` };
  const file = join(sailDir, 'workflows', name, 'workflow.ts');
  if (!existsSync(file)) {
    return { refused: `no workflow '${name}': ${relative(dirname(sailDir), file)} doesn't exist` };
  }
  return { file };
}

/**
 * The definitions under `sailDir` with its workflow package's stages and intakes merged in, and every problem `sail
 * check` and `loadWorkflow()` both refuse: a file of either that won't load or holds the wrong definition, and the
 * layout's rules applied to `.sail/` and to the package alike. The package's workflows are not the repository's: a run
 * starts only from `.sail/workflows/<name>/`. `graph` is the import graph read with the package. `own` is `.sail/`'s
 * definitions alone.
 */
export async function packagedDefinitions(
  sailDir: string,
  graph: ImportGraph,
  pkg?: WorkflowPackage,
): Promise<{ definitions: Definitions; own: Definitions; problems: DefinitionProblem[] }> {
  const own = await loadDefinitions(sailDir);
  const loaded = pkg === undefined ? undefined : await loadDefinitions(pkg.dir);
  // The package's `workflows/<name>/` holds a builder and the stages of `.sail/workflows/<name>/`, which has the
  // workflow.ts, and is read only when `.sail/workflows/` names it: a repository may take some of the package's workflows.
  const packaged =
    loaded === undefined || pkg === undefined
      ? undefined
      : (() => {
          const named = (file: string) => {
            const path = relative(join(pkg.dir, 'workflows'), file);
            if (path.startsWith('..')) return true;
            const [folder = ''] = path.split(sep);
            return path !== '' && existsSync(join(sailDir, 'workflows', folder));
          };
          return {
            ...loaded,
            stages: loaded.stages.filter((stage) => named(stage.file)),
            intakes: loaded.intakes.filter((intake) => named(intake.file)),
            problems: loaded.problems.filter(
              (problem) =>
                named(problem.file) &&
                !(problem.message === 'holds no workflow.ts' && dirname(problem.file) === join(pkg.dir, 'workflows')),
            ),
          };
        })();
  const definitions: Definitions =
    packaged === undefined
      ? own
      : {
          ...own,
          stages: [...own.stages, ...packaged.stages],
          intakes: [...own.intakes, ...packaged.intakes],
          problems: [...own.problems, ...packaged.problems],
        };
  // A `.sail/workflows/<name>/` file and the package's `workflows/<name>/` share one owner, so both roots are read.
  const roots = pkg === undefined ? [sailDir] : [sailDir, pkg.dir];
  const all = [
    ...definitions.problems,
    ...layoutProblems(sailDir, definitions, graph, roots),
    ...(packaged === undefined || pkg === undefined ? [] : layoutProblems(pkg.dir, packaged, graph, roots)),
  ];
  const seen = new Set<string>();
  const problems = all
    .filter((problem) => {
      const key = `${problem.file}\0${problem.message}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort(byFile);
  return { definitions, own, problems };
}

/**
 * Imports `<sailDir>/workflows/<name>/workflow.ts` with the stages it reaches and its intake. It is refused when the
 * name isn't one, the file is missing, or any file in its import graph has a problem `sail check` would refuse: one
 * that won't import or holds the wrong definition, a private file of another workflow, or two reached stages of one
 * name. A problem elsewhere under `.sail/` doesn't refuse it. Reading the import graph failing is a crash, and throws.
 */
export async function loadWorkflow(
  sailDir: string,
  name: string,
  options: { package?: WorkflowPackage } = {},
): Promise<LoadedWorkflow | { refused: string }> {
  const found = findWorkflowFile(sailDir, name);
  if ('refused' in found) return found;
  const { file } = found;
  const dir = dirname(file);
  const pkg = options.package;
  const at = (path: string) =>
    pkg !== undefined && path.startsWith(`${pkg.dir}${sep}`)
      ? `${pkg.name}/${relative(pkg.dir, path).split(sep).join('/')}`
      : relative(dirname(sailDir), path);

  const clash = pkg === undefined ? undefined : registerWorkflowPackage(pkg);
  if (clash !== undefined) return clash;
  const imports = await importGraph(sailDir, pkg === undefined ? {} : { package: pkg });
  if ('internal' in imports) throw new Error(`could not read the import graph of ${sailDir}\n${imports.internal}`);
  const { definitions, problems: merged } = await packagedDefinitions(sailDir, imports.graph, pkg);
  const files = importedFrom(file, imports.graph);
  const inGraph = new Set(files);
  const problems = merged.filter((problem) => inGraph.has(problem.file));
  if (problems.length > 0) return { refused: problems.map((p) => `${at(p.file)}: ${p.message}`).join('\n') };

  // Every file here imported without a problem, so these imports return the modules Bun has cached: the stage objects
  // the workflow imported are the ones in their own modules' exports.
  const workflow: Workflow = (await import(file)).default;
  const stages: ReachedStage[] = [];
  for (const stage of reach({ file }, definitions, imports.graph)) {
    const module: Record<string, unknown> = await import(stage.file);
    const definition = Object.values(module).find(isStageDefinition) as StageDefinition;
    stages.push({ definition, dir: dirname(stage.file), module });
  }
  const budget = workflowBudgetProblem(workflow.budget);
  if (budget !== undefined) return { refused: `${at(file)}: its budget ${budget}` };
  const read = readSettings(dir, workflow);
  if ('refused' in read) return { refused: `${at(read.file)}: ${read.refused}` };
  const intake = await findIntake(workflow.intake, definitions, inGraph);
  if (intake === undefined) {
    const why = 'is neither built in nor exported by an intake.ts it imports';
    return { refused: `${at(file)}: its intake '${workflow.intake.name}' ${why}` };
  }
  const modules = new Map<string, Record<string, unknown>>();
  for (const each of files) {
    try {
      modules.set(each, await import(each));
    } catch {
      // A file the workflow imports values from has imported already. This one only lends types, and never runs.
    }
  }
  return {
    name,
    workflow,
    dir,
    files,
    modules,
    stages,
    intake,
    ...(read.settings === undefined ? {} : { settings: read.settings }),
    ...(read.file === undefined ? {} : { settingsFile: read.file }),
    ...(pkg === undefined ? {} : { package: pkg }),
  };
}
