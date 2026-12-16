// dependency-watch's verdict rules: where the verdicts file is, reading it as a cache, choosing the fixes one run
// judges and computing the verdicts to remember. No spawn and no port: the stages around it read and write the file.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { byName, pick, rank } from './advisories.mjs';

export const VERSION = 1;

const DAY = 24 * 60 * 60 * 1000;
const RUNS_DIR = '.sail-runs';

/**
 * The clone's `.sail-runs/dependency-watch/verdicts.json`, found from the config's path as the engine finds a run's
 * repository: a config at `<runs>/<run>/definition/.sail/project.yaml` is that runs folder's clone's, and any other
 * is the repository holding its `.sail/`.
 */
export function verdictsFile(configPath) {
  const tail = ['dependency-watch', 'verdicts.json'];
  const sailDir = dirname(configPath);
  const definition = dirname(sailDir);
  const runs = dirname(dirname(definition));
  if (basename(definition) === 'definition' && basename(runs) === RUNS_DIR) return join(runs, ...tail);
  return join(definition, RUNS_DIR, ...tail);
}

const isUncleared = (list) =>
  list === undefined ||
  (Array.isArray(list) &&
    list.every(
      (each) =>
        each !== null &&
        typeof each === 'object' &&
        typeof each.dependency === 'string' &&
        typeof each.tried === 'string',
    ));

const isEntry = (entry) =>
  entry !== null &&
  typeof entry === 'object' &&
  typeof entry.package === 'string' &&
  typeof entry.advisory === 'string' &&
  Array.isArray(entry.versions) &&
  entry.versions.every((version) => typeof version === 'string') &&
  typeof entry.judgedAt === 'string' &&
  !Number.isNaN(Date.parse(entry.judgedAt)) &&
  typeof entry.runId === 'string' &&
  isUncleared(entry.uncleared);

/** The verdicts file as a cache: never throws, and a file it can't trust is no verdicts at all. */
export function readVerdicts(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    const missing = error?.code === 'ENOENT';
    return { state: missing ? 'missing' : 'unreadable', verdicts: [], error: String(error?.message ?? error) };
  }
  const unreadable = (error) => ({ state: 'unreadable', verdicts: [], error });
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return unreadable(`${file} is not JSON`);
  }
  if (parsed === null || typeof parsed !== 'object' || parsed.version !== VERSION || !Array.isArray(parsed.verdicts))
    return unreadable(`${file} is not a version ${VERSION} verdicts file`);
  if (!parsed.verdicts.every(isEntry)) return unreadable(`${file} holds an entry of the wrong shape`);
  return { state: 'read', verdicts: parsed.verdicts, error: null };
}

/** Writes the file whole: a temporary file beside it, renamed over it. May throw. */
export function writeVerdicts(file, verdicts) {
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify({ version: VERSION, verdicts }, null, 2)}\n`);
  renameSync(temporary, file);
}

const sameVersions = (a, b) => a.length === b.length && a.every((version, at) => version === b[at]);

/**
 * The fixes one run judges: those with an advisory that has no entry for its package, id and pinned versions come
 * first (unjudged), then those whose entries are all there but not all fresh (expired), each worst first. The first
 * `maxJudged` go to the agent, the rest are deferred, and a fix with every advisory fresh is remembered.
 */
export function select(fixes, verdicts, { maxJudged, verdictDays, now }) {
  const unjudged = [];
  const expired = [];
  const remembered = [];
  for (const fix of fixes) {
    const versions = [...fix.from].sort();
    let standing = 'remembered';
    for (const advisory of fix.advisories) {
      const entry = verdicts.find(
        (each) =>
          each.uncleared === undefined &&
          each.package === fix.package &&
          each.advisory === advisory.id &&
          sameVersions(each.versions, versions),
      );
      if (entry === undefined) {
        standing = 'unjudged';
        break;
      }
      const age = now - Date.parse(entry.judgedAt);
      if (!(age >= 0 && age < verdictDays * DAY)) standing = 'expired';
    }
    if (standing === 'remembered') remembered.push(fix.package);
    else (standing === 'unjudged' ? unjudged : expired).push(fix);
  }
  const worst = (a, b) =>
    rank(a.severity) - rank(b.severity) || Number(b.direct) - Number(a.direct) || byName(a.package, b.package);
  const queue = [...unjudged.sort(worst), ...expired.sort(worst)];
  return {
    fixes: queue.slice(0, maxJudged),
    remembered,
    deferred: queue.slice(maxJudged).map((fix) => fix.package),
  };
}

/**
 * The verdicts to write after a run judged `judged`: the old entries whose advisory the audit still reports, with a fix
 * judged unreachable given new entries dated `now`, one judged reachable losing its entries and one the agent left
 * unjudged keeping them. Only unreachable verdicts are ever written.
 */
export function nextVerdicts(verdicts, { audited, judged, judgments, now, runId }) {
  const current = new Set(audited.flatMap((fix) => fix.advisories.map((a) => `${fix.package}\0${a.id}`)));
  const { unreachable, file, waiting } = pick(judged, judgments, Number.POSITIVE_INFINITY);
  const dropped = new Set(
    [...file, ...waiting, ...unreachable].flatMap((fix) => fix.advisories.map((a) => `${fix.package}\0${a.id}`)),
  );
  const kept = verdicts.filter(
    (entry) =>
      current.has(`${entry.package}\0${entry.advisory}`) && !dropped.has(`${entry.package}\0${entry.advisory}`),
  );
  const judgedAt = new Date(now).toISOString();
  const added = unreachable.flatMap((fix) =>
    fix.advisories.map((a) => ({
      package: fix.package,
      advisory: a.id,
      versions: [...fix.from].sort(),
      judgedAt,
      runId,
    })),
  );
  return [...kept, ...added].sort((a, b) => byName(a.package, b.package) || byName(a.advisory, b.advisory));
}

const sameTried = (a, b) => {
  const key = (list) =>
    list
      .map((each) => `${each.dependency}@${each.tried}`)
      .sort()
      .join(',');
  return key(a) === key(b);
};

/**
 * The verdicts after a trial left some advisories `uncleared` (`{ package, advisory, versions, tried }`): an item with a
 * fresh entry of the same package, advisory, versions and tried versions keeps it (`remembered`); any other gets a new
 * entry dated `now` in place of the old one (`recorded`). An `uncleared` entry whose advisory some update `cleared` now
 * is dropped, and every other entry stays.
 */
export function rememberUncleared(verdicts, { uncleared, cleared, verdictDays, now, runId }) {
  const id = (entry) => `${entry.package}\0${entry.advisory ?? entry.id}`;
  const clearedNow = new Set(cleared.map(id));
  const items = new Set(uncleared.map(id));
  const judgedAt = new Date(now).toISOString();
  const remembered = [];
  const recorded = [];
  const next = verdicts.filter((entry) => !(entry.uncleared !== undefined && clearedNow.has(id(entry))));
  const result = [];
  for (const entry of next) {
    if (!items.has(id(entry))) result.push(entry);
  }
  for (const item of uncleared) {
    const old = next.find(
      (entry) =>
        id(entry) === id(item) &&
        entry.uncleared !== undefined &&
        sameVersions(entry.versions, item.versions) &&
        sameTried(entry.uncleared, item.tried),
    );
    const age = old === undefined ? Number.NaN : now - Date.parse(old.judgedAt);
    if (old !== undefined && age >= 0 && age < verdictDays * DAY) {
      result.push(old);
      remembered.push(item.package);
    } else {
      result.push({
        package: item.package,
        advisory: item.advisory,
        versions: item.versions,
        judgedAt,
        runId,
        uncleared: item.tried,
      });
      recorded.push(item.package);
    }
  }
  const unique = (list) => [...new Set(list)];
  return {
    verdicts: result.sort((a, b) => byName(a.package, b.package) || byName(a.advisory, b.advisory)),
    recorded: unique(recorded),
    remembered: unique(remembered),
  };
}
