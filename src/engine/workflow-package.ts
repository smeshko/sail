import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ProjectConfig } from './config';

/** The directory inside a run's `definition/` that holds its copy of the workflow package. */
export const PACKAGE_COPY = '.sail-package';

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
  const dir = options.copy === undefined ? resolve(root, wanted.path) : resolve(options.copy);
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

const registered = new Map<string, string>();

/**
 * Registers every `.ts`, `.mjs` and `.js` file of `pkg` as the Bun virtual module `<name>/<path>` (and the `.ts` path
 * without its extension), each answering with the module imported by its absolute path, so the object a `.sail/` file
 * imports is the one `loadDefinitions(pkg.dir)` finds. A virtual module, as `sail` is, because an `onResolve` hook never
 * runs for imports inside loaded files (Bun #40398). Registering the same name and directory again does nothing; the
 * same name with another directory throws, for the plugin is process-global. Never run on import.
 */
export function registerWorkflowPackage(pkg: WorkflowPackage): void {
  const known = registered.get(pkg.name);
  if (known === pkg.dir) return;
  if (known !== undefined) {
    throw new Error(`workflow package '${pkg.name}' is already registered from ${known}, so it can't be ${pkg.dir}`);
  }
  const files = [...new Bun.Glob('**/*.{ts,mjs,js}').scanSync({ cwd: pkg.dir })].filter(
    (file) => !file.split('/').includes('node_modules'),
  );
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
}
