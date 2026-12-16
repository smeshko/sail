// dependency-watch's pure rules: `bun audit --json` and `bun.lock` read into fixes, the advisories a ticket already
// names, the fixes to file and a ticket's text. No spawn and no port: the stages around it do those.
// Runs on Bun (`Bun.JSONC`, `Bun.semver`).
import { broughtBy } from './updates.mjs';

const SEVERITIES = ['critical', 'high', 'moderate', 'low'];
export const rank = (severity) => {
  const at = SEVERITIES.indexOf(severity);
  return at === -1 ? SEVERITIES.length : at;
};
export const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The `GHSA-…` id in an advisory's url, else the url itself. */
const idOf = (url) => /GHSA(?:-[0-9a-z]{4}){3}/i.exec(url)?.[0] ?? url;

/** The advisories `bun audit --json` printed, but one with no url, or why its stdout is no advisory report. */
export function readAudit(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { reached: false, error: `bun audit printed no JSON: ${stdout.trim().slice(0, 300) || '(nothing)'}` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    return { reached: false, error: 'bun audit printed JSON that is no object of advisories' };
  const advisories = [];
  for (const [name, list] of Object.entries(parsed)) {
    if (!Array.isArray(list)) return { reached: false, error: `bun audit's entry for ${name} is no list` };
    for (const each of list) {
      const url = String(each?.url ?? '');
      // No url, no id: nothing could ever tell whether a ticket names it.
      if (url.trim() === '') continue;
      advisories.push({
        package: name,
        id: idOf(url),
        url,
        title: String(each?.title ?? ''),
        severity: String(each?.severity ?? 'low'),
        range: String(each?.vulnerable_versions ?? ''),
      });
    }
  }
  return { reached: true, advisories };
}

/** Package name to its versions in `bun.lock`'s `packages`: the first element of each entry, split at its last `@`. */
export function installedVersions(lockText) {
  const versions = {};
  for (const entry of Object.values(Bun.JSONC.parse(lockText).packages ?? {})) {
    const spec = Array.isArray(entry) ? entry[0] : undefined;
    if (typeof spec !== 'string') continue;
    const at = spec.lastIndexOf('@');
    if (at <= 0) continue;
    const name = spec.slice(0, at);
    const version = spec.slice(at + 1);
    versions[name] ??= [];
    if (!versions[name].includes(version)) versions[name].push(version);
  }
  return versions;
}

/** The names the root workspace's dependency blocks list. */
export function directNames(lockText) {
  const root = Bun.JSONC.parse(lockText).workspaces?.[''] ?? {};
  const names = new Set();
  for (const block of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'])
    for (const name of Object.keys(root[block] ?? {})) names.add(name);
  return [...names];
}

/** A description without its `## Added by the update` section: that heading up to the next `## ` heading or the end. */
const withoutAdded = (text) => text.replace(/^## Added by the update[ \t]*$[\s\S]*?(?=^## |(?![\s\S]))/gm, '');

const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The advisories of `advisories` some ticket names, whatever its state: one whose title or description names both the
 * advisory's package and its id, so a ticket about one package doesn't count for another package the same id covers.
 * A family ticket's `## Added by the update` section lists advisories the update brings in, which no ticket covers, so
 * it is read as if it were absent. Returns the same objects it was given.
 */
export function ticketedAdvisories(advisories, tickets) {
  const texts = tickets.map((ticket) => `${ticket.title ?? ''}\n${withoutAdded(ticket.description ?? '')}`);
  return advisories.filter(({ package: name, id }) => {
    if (id === '' || name === '') return false;
    const idPattern = new RegExp(`(?<![0-9A-Za-z-])${literal(id)}(?![0-9A-Za-z-])`, 'i');
    const namePattern = new RegExp(`(?<![0-9A-Za-z@/._-])${literal(name)}(?![0-9A-Za-z@/_-]|\\.[0-9A-Za-z])`, 'i');
    return texts.some((text) => idPattern.test(text) && namePattern.test(text));
  });
}

/** The highest `<X` bound of a range, or null when it has none. */
function upperBound(range) {
  const bounds = [...range.matchAll(/(?:^|[\s|])<(\d[^\s|]*)/g)].map((match) => match[1]);
  if (bounds.length === 0) return null;
  return bounds.reduce((high, each) => (Bun.semver.order(each, high) > 0 ? each : high));
}

/** One fix per package, worst severity first, then by name. */
export function fixesOf(advisories, lockText) {
  const installed = installedVersions(lockText);
  const direct = new Set(directNames(lockText));
  const byPackage = new Map();
  for (const advisory of advisories) {
    if (!byPackage.has(advisory.package)) byPackage.set(advisory.package, []);
    byPackage.get(advisory.package).push(advisory);
  }
  const brought = broughtBy(lockText);
  const fixes = [];
  for (const [name, list] of byPackage) {
    const have = installed[name] ?? [];
    const hit = have.filter((version) => list.some((a) => a.range !== '' && Bun.semver.satisfies(version, a.range)));
    const from = hit.length > 0 ? hit : have;
    const via = direct.has(name)
      ? []
      : [...new Set(from.flatMap((version) => brought.get(`${name}@${version}`) ?? []))].sort();
    const bounds = list.map((a) => upperBound(a.range));
    fixes.push({
      package: name,
      direct: direct.has(name),
      from,
      via,
      to: bounds.some((b) => b === null)
        ? null
        : bounds.reduce((high, each) => (Bun.semver.order(each, high) > 0 ? each : high)),
      severity: list.reduce((worst, a) => (rank(a.severity) < rank(worst) ? a.severity : worst), list[0].severity),
      advisories: list,
    });
  }
  return fixes.sort((a, b) => rank(a.severity) - rank(b.severity) || byName(a.package, b.package));
}

/**
 * Whether a judgment counts as reachable: unless it says unreachable and rests on a trace or on the platform. An
 * unreachable verdict whose code was not traced is a guess, so it counts as reachable.
 */
export const reaches = (judgment) =>
  !(judgment.reachable === false && (judgment.traced === true || judgment.platform === true));

/** One advisory's line of evidence on a ticket, saying so when its verdict was not traced. */
export function evidenceLine(advisory, judgment) {
  if (judgment === undefined) return `- ${advisory.id}: (not judged)`;
  const guess = judgment.traced === false && judgment.platform === false;
  return `- ${advisory.id}: ${judgment.evidence}${guess ? ' (not traced, so treated as reachable)' : ''}`;
}

/** Splits the fixes by their judgments: to file (at most `max`), waiting, unreachable and unjudged. */
export function pick(fixes, judgments, max) {
  const out = { file: [], waiting: [], unreachable: [], unjudged: [] };
  const reachable = [];
  for (const fix of fixes) {
    const mine = fix.advisories.map((a) => judgments.find((j) => j.package === fix.package && j.advisory === a.id));
    if (mine.some((j) => j === undefined)) out.unjudged.push(fix);
    else if (mine.every((j) => !reaches(j))) out.unreachable.push(fix);
    else reachable.push(fix);
  }
  reachable.sort((a, b) => rank(a.severity) - rank(b.severity) || byName(a.package, b.package));
  out.file = reachable.slice(0, max);
  out.waiting = reachable.slice(max);
  return out;
}

/** A ticket's title, description and labels for one fix. */
export function ticketOf(fix, evidence, runId) {
  const from = fix.from.join(', ');
  const ranges = fix.advisories.map((a) => a.range).join(', ');
  const to = fix.to ?? `a version outside ${ranges}`;
  const lines = [
    `Update \`${fix.package}\` from ${from} to ${to}.`,
    '',
    `- Package: \`${fix.package}\` (${fix.direct ? 'a direct dependency' : 'a transitive dependency'})`,
    `- From: ${from}`,
    `- To: ${to}`,
    '',
    '## Advisories',
    '',
    ...fix.advisories.map((a) => `- ${a.id} (${a.severity}): ${a.title} ${a.url}`),
    '',
    '## Why sail reaches it',
    '',
    evidence,
    '',
    `Filed by the dependency-watch workflow, \`sail run ${runId}\`.`,
  ];
  return {
    title: `Update ${fix.package} from ${from} to ${to}`,
    description: lines.join('\n'),
    labels: ['bug', 'core', 'groom'],
  };
}
