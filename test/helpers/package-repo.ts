// The workflow-package fixture (ADW-621) copied into a temporary repository: `.sail/` in the repository, and the package
// beside it as `../workflow-package`, as the fixture's `project.yaml` names it. The package's name is rewritten to one
// unique to the caller, since a runtime import of a package is a virtual module for the whole process.
import { cpSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const PACKAGE_FIXTURE = join(import.meta.dir, '..', 'fixtures', 'package');
export const FIXTURE_PACKAGE_NAME = 'sail-fixture-package';

let counter = 0;

export interface PackageRepo {
  /** The package's name in this copy. */
  name: string;
  /** The copy's `.sail/`. */
  sail: string;
  /** The package directory, beside the repository. */
  packageDir: string;
}

function rewrite(dir: string, from: string, to: string): void {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) rewrite(path, from, to);
    else if (/\.(ts|json)$/.test(entry)) {
      const text = readFileSync(path, 'utf8');
      if (text.includes(from)) writeFileSync(path, text.replaceAll(from, to));
    }
  }
}

/** Copies the fixture into `repoDir` (its `.sail/`) and `dirname(repoDir)/workflow-package`, under a unique name. */
export function copyPackageRepo(repoDir: string, options: { unique?: boolean } = {}): PackageRepo {
  const sail = join(repoDir, '.sail');
  const packageDir = join(dirname(repoDir), 'workflow-package');
  cpSync(join(PACKAGE_FIXTURE, 'repo', '.sail'), sail, { recursive: true });
  cpSync(join(PACKAGE_FIXTURE, 'workflow-package'), packageDir, { recursive: true });
  const name = options.unique === false ? FIXTURE_PACKAGE_NAME : `${FIXTURE_PACKAGE_NAME}-${process.pid}-${++counter}`;
  if (name !== FIXTURE_PACKAGE_NAME) {
    rewrite(sail, FIXTURE_PACKAGE_NAME, name);
    rewrite(packageDir, FIXTURE_PACKAGE_NAME, name);
  }
  return { name, sail, packageDir };
}
