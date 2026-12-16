// dependency-watch's lockfile and update rules: which direct dependencies bring a package in, which of them pin each
// other (a family), what a trial update of a family cleared, and which families to try together when none alone
// clears an advisory they both bring in. No spawn and no port: the stages around it do those.
// Runs on Bun (`Bun.JSONC`).
import { directNames, evidenceLine, pick, rank, reaches } from './advisories.mjs';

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

const versionInLock = (packages, name) => versionOf(packages[name]);

/**
 * The families to try: each family of direct dependencies holding a name some fix's `via` lists, as
 * `{ key, dependencies: [{ name, from }] }`, `key` the sorted names joined with `,` and `from` the lock's own version of
 * the dependency. Sorted by key.
 */
export function groupsOf(fixes, lockText) {
  const packages = parts(lockText);
  const wanted = new Set(fixes.flatMap((fix) => fix.via ?? []));
  return families(lockText)
    .filter((family) => family.some((name) => wanted.has(name)))
    .map((names) => ({
      key: names.join(','),
      dependencies: names.map((name) => ({ name, from: versionInLock(packages, name) ?? '' })),
    }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

const same = (a, b) => a.package === b.package && a.id === b.id;

/**
 * What a trial update of `group` did, from the first audit's advisories `reported` and `read`, either
 * `{ versions, advisories }` (the second audit's) or `{ error }`: the versions tried, the advisories the second audit
 * lacks (`cleared`) and those it adds (`added`). A failed trial has `tried` false, no `to` and empty lists. `except`
 * names advisories a smaller update already cleared: a combined trial leaves them out of its `cleared`.
 */
export function trialOutcome(group, reported, read, except = []) {
  if (read.error !== undefined)
    return {
      dependencies: group.dependencies.map(({ name, from }) => ({ name, from, to: null })),
      tried: false,
      error: read.error,
      cleared: [],
      added: [],
    };
  return {
    dependencies: group.dependencies.map(({ name, from }) => ({ name, from, to: read.versions?.[name] ?? null })),
    tried: true,
    error: null,
    cleared: reported.filter(
      (each) => !read.advisories.some((other) => same(each, other)) && !except.some((other) => same(each, other)),
    ),
    added: read.advisories.filter((each) => !reported.some((other) => same(each, other))),
  };
}

/**
 * The sets of families to try together: for each fix with a `via`, the single-family `outcomes` holding a `via` name,
 * when there is more than one, every one was tried and none cleared one of the fix's advisories. One group per
 * distinct set, `{ key, dependencies: [{ name, from }] }` with the dependencies sorted by name, `key` their names
 * joined with `,`, sorted by key.
 */
export function togetherOf(fixes, outcomes) {
  const found = new Map();
  for (const fix of fixes) {
    if ((fix.via ?? []).length === 0) continue;
    const mine = outcomes.filter((outcome) => outcome.dependencies.some((each) => fix.via.includes(each.name)));
    if (mine.length < 2 || !mine.every((outcome) => outcome.tried)) continue;
    const left = fix.advisories.some((advisory) => mine.every((o) => !o.cleared.some((each) => same(each, advisory))));
    if (!left) continue;
    const dependencies = mine
      .flatMap((outcome) => outcome.dependencies.map(({ name, from }) => ({ name, from })))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const key = dependencies.map((each) => each.name).join(',');
    if (!found.has(key)) found.set(key, { key, dependencies });
  }
  return [...found.values()].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

const worstOf = (advisories) =>
  advisories.reduce(
    (worst, each) => (rank(each.severity) < rank(worst) ? each.severity : worst),
    advisories[0].severity,
  );
/**
 * The fixes that go on after the trials. A fix with no `via` stays as it is. Any other keeps the advisories some tried
 * family of its `via` cleared, with its severity recomputed, and is dropped when none is left. An advisory no family
 * cleared is `uncleared`, `{ package, advisory, versions, tried: [{ dependency, tried }] }`, when every family of its
 * `via` was tried, else its package is `untried`. `groups` may end with the combined trials of `togetherOf`: they hold
 * the `via` names too, so they count as well, and `tried` lists each dependency and version once.
 */
export function narrow(fixes, groups) {
  const out = { fixes: [], uncleared: [], untried: [] };
  for (const fix of fixes) {
    if ((fix.via ?? []).length === 0) {
      out.fixes.push(fix);
      continue;
    }
    const mine = groups.filter((group) => group.dependencies.some((each) => fix.via.includes(each.name)));
    const kept = [];
    for (const advisory of fix.advisories) {
      if (mine.some((group) => group.cleared.some((each) => same(each, advisory)))) kept.push(advisory);
      else if (mine.length > 0 && mine.every((group) => group.tried))
        out.uncleared.push({
          package: fix.package,
          advisory: advisory.id,
          versions: [...fix.from].sort(),
          tried: mine
            .flatMap((group) => group.dependencies.map((each) => ({ dependency: each.name, tried: each.to })))
            .filter(
              (each, at, all) =>
                all.findIndex((other) => other.dependency === each.dependency && other.tried === each.tried) === at,
            ),
        });
      else if (!out.untried.includes(fix.package)) out.untried.push(fix.package);
    }
    if (kept.length > 0) out.fixes.push({ ...fix, severity: worstOf(kept), advisories: kept });
  }
  return out;
}

const clearedBy = (group, fix) => fix.advisories.some((a) => group.cleared.some((each) => same(each, a)));
const subjectOrder = (a, b) => rank(a.severity) - rank(b.severity) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * What a run files, at most `max` tickets: `{ file, waiting, unreachable, unjudged }`. A fix is classed as `pick` does.
 * A reachable fix no tried group cleared one of the advisories of is a subject of its own (`{ kind: 'package', fix }`);
 * each tried group with at least one reachable fix it cleared is one subject (`{ kind: 'dependency', group, fixes }`,
 * `fixes` every judged fix it cleared, a direct one whose own update it is included, so one update is one ticket). Subjects go worst severity first, and
 * `waiting` holds the reachable fixes on no filed subject.
 */
export function subjects(fixes, judgments, groups, max) {
  const picked = pick(fixes, judgments, Number.POSITIVE_INFINITY);
  const reachable = [...picked.file, ...picked.waiting];
  const judged = [...reachable, ...picked.unreachable];
  const tried = groups.filter((group) => group.tried);
  const all = [];
  for (const fix of reachable) {
    if (!tried.some((group) => clearedBy(group, fix)))
      all.push({ kind: 'package', name: fix.package, severity: fix.severity, fix });
  }
  for (const group of tried) {
    const members = judged.filter((fix) => clearedBy(group, fix));
    const mine = members.filter((fix) => reachable.includes(fix));
    if (mine.length === 0) continue;
    all.push({
      kind: 'dependency',
      name: group.dependencies[0]?.name ?? '',
      severity: worstOf(mine.map((fix) => ({ severity: fix.severity }))),
      group,
      fixes: members,
    });
  }
  all.sort(subjectOrder);
  const file = all.slice(0, max);
  const onFiled = new Set(file.flatMap((each) => (each.kind === 'package' ? [each.fix] : each.fixes)));
  return {
    file,
    waiting: reachable.filter((fix) => !onFiled.has(fix)),
    unreachable: picked.unreachable,
    unjudged: picked.unjudged,
  };
}

const advisoryLine = (a) => `- \`${a.package}\` ${a.id} (${a.severity}): ${a.title} ${a.url}`;

/** A family's ticket: the title and description naming what the update clears, adds and why sail reaches it. */
export function groupTicketOf(group, fixes, judgments, runId) {
  const updates = group.dependencies.map((each) => `${each.name} from ${each.from} to ${each.to ?? 'latest'}`);
  const names = group.dependencies.map((each) => `\`${each.name}\``).join(' and ');
  const reasons = fixes.flatMap((fix) =>
    fix.advisories.map((advisory) => {
      const judgment = judgments.find((j) => j.package === fix.package && j.advisory === advisory.id);
      const line = evidenceLine(advisory, judgment).slice(2);
      return `- \`${fix.package}\` ${line}${judgment !== undefined && !reaches(judgment) ? ' (unreachable)' : ''}`;
    }),
  );
  const lines = [
    `Update ${names}: a trial update of ${group.dependencies.length === 1 ? 'it' : 'them'} on the lockfile alone clears the advisories below.`,
    '',
    ...group.dependencies.map((each) => `- \`${each.name}\`: ${each.from} to ${each.to ?? 'latest'}`),
    '',
    '## Clears',
    '',
    ...group.cleared.map(advisoryLine),
    ...(group.added.length > 0 ? ['', '## Added by the update', '', ...group.added.map(advisoryLine)] : []),
    '',
    '## Why sail reaches it',
    '',
    ...reasons,
    '',
    `Filed by the dependency-watch workflow, \`sail run ${runId}\`.`,
  ];
  return { title: `Update ${updates.join(' and ')}`, description: lines.join('\n'), labels: ['bug', 'core', 'groom'] };
}
