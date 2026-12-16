// What a fresh `sail watch` would register of the clone's workflow package, as a comparable string, and how two such
// states differ. A running watcher holds the package it started on, so it checks this every minute (ADW-659).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type ProjectConfig, readConfig } from '../engine/config';
import { packageFiles, resolveWorkflowPackage } from '../engine/workflow-package';

interface State {
  name: string;
  version: string;
  dir: string;
  hash: string;
}

/**
 * The state of the workflow package the clone's own `project.yaml` names: its name, version, resolved directory and a
 * hash of the module files a start registers, then `package.json`. Undefined when none is named or it can't be read now.
 */
export function workflowPackageState(sailDir: string, root: string = dirname(sailDir)): string | undefined {
  try {
    const config = readConfig(sailDir);
    return 'issues' in config ? undefined : configPackageState(config, root);
  } catch {
    return undefined;
  }
}

/**
 * The same state, of the workflow package `config` names, resolved against the clone's `root`. A watcher reads it from
 * the `project.yaml` its re-read reads, the one the default branch's tip commits (`committedWatches().config()`).
 */
export function configPackageState(config: Pick<ProjectConfig, 'workflowPackage'>, root: string): string | undefined {
  try {
    if (config.workflowPackage === undefined) return undefined;
    const resolved = resolveWorkflowPackage(config, root);
    if ('refused' in resolved || resolved.package === undefined) return undefined;
    const { name, version, dir } = resolved.package;
    const hash = createHash('sha256');
    for (const file of packageFiles(dir)) {
      hash
        .update(file)
        .update('\0')
        .update(readFileSync(join(dir, file)))
        .update('\0');
    }
    hash.update(readFileSync(join(dir, 'package.json')));
    return JSON.stringify({ name, version, dir, hash: hash.digest('hex') } satisfies State);
  } catch {
    return undefined;
  }
}

function parse(text: string): State | undefined {
  try {
    const value = JSON.parse(text) as State | null;
    return value !== null && typeof value === 'object' && typeof value.name === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

/** What differs between two states of one package, or nothing: equal states, two names, or a state that is no state. */
export function workflowPackageChange(before: string, after: string): { name: string; what: string } | undefined {
  if (before === after) return undefined;
  const a = parse(before);
  const b = parse(after);
  if (a === undefined || b === undefined || a.name !== b.name) return undefined;
  if (a.dir !== b.dir) return { name: b.name, what: `path ${a.dir} → ${b.dir}` };
  if (a.version !== b.version) return { name: b.name, what: `version ${a.version} → ${b.version}` };
  return { name: b.name, what: 'its files changed' };
}
