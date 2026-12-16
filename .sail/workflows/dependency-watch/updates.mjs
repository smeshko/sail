// dependency-watch's lockfile and update rules: which direct dependencies bring a package in, which of them pin each
// other (a family), and what a trial update of a family cleared. No spawn and no port: the stages around it do those.
// Runs on Bun (`Bun.JSONC`).
import { directNames } from './advisories.mjs';

/** True when a dependency spec names one version exactly: no range operator, wildcard or tag. */
const exact = (spec) => typeof spec === 'string' && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/.test(spec);

const parts = (lockText) => {
  const lock = Bun.JSONC.parse(lockText);
  return lock.packages ?? {};
};

const versionOf = (entry) => {
  const spec = Array.isArray(entry) ? entry[0] : undefined;
  if (typeof spec !== 'string') return null;
  const at = spec.lastIndexOf('@');
  return at <= 0 ? null : spec.slice(at + 1);
};

/** The names an entry depends on: its dependencies, optional dependencies and the peers not marked optional. */
function dependenciesOf(entry) {
  const block = Array.isArray(entry) && entry[2] !== null && typeof entry[2] === 'object' ? entry[2] : {};
  const optionalPeers = new Set(block.optionalPeers ?? []);
  return [
    ...Object.keys(block.dependencies ?? {}),
    ...Object.keys(block.optionalDependencies ?? {}),
    ...Object.keys(block.peerDependencies ?? {}).filter((name) => !optionalPeers.has(name)),
  ];
}

/** The key a dependency of the entry at `key` resolves to: `key/<name>`, then each shorter prefix, then `<name>`. */
function resolve(packages, key, name) {
  const segments = key.split('/');
  // A scoped name takes two segments: rebuild the path as the lock writes it.
  const path = [];
  for (let at = 0; at < segments.length; at += 1) {
    if (segments[at].startsWith('@') && at + 1 < segments.length) {
      path.push(`${segments[at]}/${segments[at + 1]}`);
      at += 1;
    } else path.push(segments[at]);
  }
  for (let depth = path.length; depth >= 0; depth -= 1) {
    const candidate = [...path.slice(0, depth), name].join('/');
    if (packages[candidate] !== undefined) return candidate;
  }
  return null;
}

/**
 * A map from `<name>@<version>` to the sorted root direct dependencies whose dependency graph reaches that copy. A root
 * is not listed for itself.
 */
export function broughtBy(lockText) {
  const packages = parts(lockText);
  const brought = new Map();
  for (const root of directNames(lockText)) {
    const seen = new Set();
    const walk = (key) => {
      if (seen.has(key)) return;
      seen.add(key);
      const entry = packages[key];
      const version = versionOf(entry);
      if (key !== root && version !== null) {
        const id = `${nameOf(key)}@${version}`;
        if (!brought.has(id)) brought.set(id, new Set());
        brought.get(id).add(root);
      }
      for (const name of dependenciesOf(entry)) {
        const next = resolve(packages, key, name);
        if (next !== null) walk(next);
      }
    };
    if (packages[root] !== undefined) walk(root);
  }
  return new Map([...brought].map(([id, roots]) => [id, [...roots].sort()]));
}

/** The package name of a lock key: the key without its nesting path. */
function nameOf(key) {
  const segments = key.split('/');
  const last = segments.at(-1);
  if (segments.length >= 2 && segments.at(-2).startsWith('@')) return `${segments.at(-2)}/${last}`;
  return last;
}

/**
 * The families of direct dependencies: connected components, each a sorted name list, of the direct dependencies where
 * one's own entry names another in `dependencies` at an exact version.
 */
export function families(lockText) {
  const packages = parts(lockText);
  const names = directNames(lockText).sort();
  const parent = new Map(names.map((name) => [name, name]));
  const find = (name) => {
    let at = name;
    while (parent.get(at) !== at) at = parent.get(at);
    return at;
  };
  for (const name of names) {
    const dependencies = Array.isArray(packages[name]) ? (packages[name][2]?.dependencies ?? {}) : {};
    for (const [other, spec] of Object.entries(dependencies)) {
      if (!parent.has(other) || !exact(spec)) continue;
      parent.set(find(other), find(name));
    }
  }
  const groups = new Map();
  for (const name of names) {
    const root = find(name);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(name);
  }
  return [...groups.values()].map((group) => group.sort()).sort((a, b) => (a[0] < b[0] ? -1 : 1));
}
