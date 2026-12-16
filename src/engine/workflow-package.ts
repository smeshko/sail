import { cpSync, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import type { ProjectConfig } from './config';
import { DEFINITION_DIR, PACKAGE_COPY } from './run-dir';

export { PACKAGE_COPY };

/** A workflow package as resolved from disk: its npm name, its version and its absolute directory. */
export interface WorkflowPackage {
  name: string;
  version: string;
  dir: string;
}

const NPM_NAME = /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/;

/**
 * Resolves a config's workflow package: none when it names none, or a refusal. The directory is `options.copy` when
 * given (a run's own copy), else the config's `path` resolved against `root`, the clone's root.
 */
export function resolveWorkflowPackage(
  config: Pick<ProjectConfig, 'workflowPackage'>,
  root: string,
  options: { copy?: string } = {},
): { package?: WorkflowPackage } | { refused: string } {
  const wanted = config.workflowPackage;
  if (wanted === undefined) return {};
  const given = options.copy === undefined ? resolve(root, wanted.path) : resolve(options.copy);
  // The real path, as `tsc` reports a file of the package.
  const dir = existsSync(given) ? realpathSync(given) : given;
  const refuse = (why: string): { refused: string } => ({ refused: `workflowPackage: ${dir} ${why}` });
  if (!existsSync(dir)) return refuse('does not exist');
  if (!statSync(dir).isDirectory()) return refuse('is not a directory');
  const file = join(dir, 'package.json');
  if (!existsSync(file)) return refuse('holds no package.json');
  let json: { name?: unknown; version?: unknown };
  try {
    json = JSON.parse(readFileSync(file, 'utf8')) as typeof json;
  } catch {
    return refuse('holds a package.json that is not JSON');
  }
  if (typeof json?.name !== 'string' || typeof json.version !== 'string') {
    return refuse('holds a package.json without a string "name" and a "version"');
  }
  if (json.name === 'sail' || json.name === 'zod' || !NPM_NAME.test(json.name)) {
    return refuse(`holds a package.json whose name '${json.name}' is no usable package name`);
  }
  if (json.version !== wanted.version) {
    return refuse(`is version ${json.version}, and project.yaml asks for ${wanted.version}`);
  }
  return { package: { name: json.name, version: json.version, dir } };
}

/** The module files of a package that a start registers: its `.ts`, `.mjs` and `.js` paths less `node_modules`, sorted. */
export function packageFiles(dir: string): string[] {
  return [...new Bun.Glob('**/*.{ts,mjs,js}').scanSync({ cwd: dir })]
    .filter((file) => !file.split('/').includes('node_modules'))
    .sort();
}

const registered = new Map<string, string>();

/**
 * Registers every `.ts`, `.mjs` and `.js` file of `pkg` as the Bun virtual module `<name>/<path>` (and the `.ts` path
 * without its extension), each answering with the module imported by its absolute path, so the object a `.sail/` file
 * imports is the one `loadDefinitions(pkg.dir)` finds. A virtual module, as `sail` is, because an `onResolve` hook never
 * runs for imports inside loaded files (Bun #40398). Registering the same name and directory again does nothing; the
 * same name with another directory is a refusal, for the plugin is process-global. Never run on import.
 */
export function registerWorkflowPackage(pkg: WorkflowPackage): { refused: string } | undefined {
  const known = registered.get(pkg.name);
  if (known === pkg.dir) return undefined;
  if (known !== undefined) {
    return { refused: `workflow package '${pkg.name}' is already registered from ${known}, so it can't be ${pkg.dir}` };
  }
  const files = packageFiles(pkg.dir);
  Bun.plugin({
    name: `sail-package:${pkg.name}`,
    setup(build) {
      for (const file of files) {
        const absolute = join(pkg.dir, file);
        const load = () => ({ exports: require(absolute) as Record<string, unknown>, loader: 'object' as const });
        build.module(`${pkg.name}/${file}`, load);
        if (file.endsWith('.ts')) build.module(`${pkg.name}/${file.slice(0, -3)}`, load);
      }
    },
  });
  registered.set(pkg.name, pkg.dir);
  return undefined;
}

/** Copies the package, less `node_modules` and `.git`, into `<runDir>/definition/.sail-package/`, where the run reads it. */
export function copyWorkflowPackage(runDir: string, pkg: Pick<WorkflowPackage, 'dir'>): void {
  cpSync(pkg.dir, join(runDir, DEFINITION_DIR, PACKAGE_COPY), {
    recursive: true,
    verbatimSymlinks: true,
    filter: (source) => !['node_modules', '.git'].includes(basename(source)),
  });
}

/** The `loadWorkflow()` option for a resolved package: none when the repository names none. */
export function packageOption(resolved: { package?: WorkflowPackage }): { package?: WorkflowPackage } {
  return resolved.package === undefined ? {} : { package: resolved.package };
}

/**
 * The workflow package of a run being resumed, from the run's own copy in `definition/.sail-package/` and never the
 * path on the machine. A header without `workflowPackage` resolves none, whatever the copy's `project.yaml` says. A copy
 * that is missing, or that holds another name or version than the header records, is a refusal.
 */
export function resolveRunPackage(
  runDir: string,
  runId: string,
  recorded: { name: string; version: string } | undefined,
): { package?: WorkflowPackage } | { refused: string } {
  if (recorded === undefined) return {};
  const copy = join(runDir, DEFINITION_DIR, PACKAGE_COPY);
  const label = `${recorded.name}@${recorded.version}`;
  if (!existsSync(join(copy, 'package.json'))) {
    return { refused: `run ${runId} has no copy of workflow package ${label} in definition/: it can't be resumed` };
  }
  const resolved = resolveWorkflowPackage({ workflowPackage: { path: copy, version: recorded.version } }, runDir, {
    copy,
  });
  if ('refused' in resolved) return { refused: `run ${runId}: ${resolved.refused}` };
  if (resolved.package?.name !== recorded.name) {
    return { refused: `run ${runId}: its copy of the workflow package is ${resolved.package?.name}, not ${label}` };
  }
  return resolved;
}
