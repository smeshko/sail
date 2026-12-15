// What the dashboard reads, and the one place it builds a path: repositories from the watcher registry, each one's
// runs, and a call's files. Every path comes from a registry entry, never from a request, and every file is checked by
// realpath to lie inside its run directory, so a name with `..`, an encoded separator, a symlink a step left, or an
// edited `events.ndjson` can't lead out. Nothing here writes.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { callPaths, isPlainName } from '../engine/call-dir';
import { foldRunCost } from '../engine/cost';
import { INTAKE_INDEX, INTAKE_STAGE } from '../engine/intake';
import { runsDir, type Source } from '../engine/run-dir';
import { RUN_HEADER_FILE, readRunHeader } from '../engine/run-header';
import { listRuns, type RunListing } from '../engine/runs';
import { validateDocument } from '../engine/schemas';
import { EVENTS_FILE, readEvents } from '../events/consumers/ndjson';
import type { Summary } from '../events/summary';
import { type RegistryEntry, type RegistryProblem, readRegistry } from '../watch/registry';
import { containedFile, inside } from './contained';
import { type OfferedQueue, offeredQueues, type RepoOffers, repoOffers } from './offers';
import { type QueueWatch, queueWatch, repoWatcher, workflowWatch } from './watch-state';

export { containedFile, inside };

/** A registered repository, with `problem` when its `.sail/` is gone. */
export type Repo = RegistryEntry & { problem?: string };

/**
 * One run as the dashboard lists it: `sail runs`' listing, its source, and its summary or null. `title` is the title
 * its intake wrote, read only when the summary names no ticket: a pull-request run's summary never does.
 */
export type RunItem = Omit<RunListing, 'dir'> & {
  source?: Source;
  summary: Summary | null;
  title?: string;
  /** The ticket key the run's work belongs to: its ticket source's, or the `ticketKey` its `pr` intake recorded. */
  ofTicket?: string;
  /** Set once the run has ended and its events hold a `codehost:merged`. */
  merged?: true;
};

/** A queue view with its workflow's watch state, from the live watcher, and the reason when it isn't watched. */
export type IndexQueue = OfferedQueue & { watch: QueueWatch };

/** A repository with its runs and its queues: what the index stream sends. */
export type IndexRepo = Repo & {
  runs: RunItem[];
  queues: IndexQueue[];
  /** What the repository offers: its watch set, and each workflow's watch or unwatch. */
  offers?: RepoOffers;
  /** The live watcher of this repository and the workflows it watches, set only while it runs in this clone. */
  watching?: { pid: number; workflows: string[] };
};

/** The files of a call the dashboard serves. */
export const CALL_FILES = ['result.json', 'session.log', 'stdout.log', 'stderr.log'] as const;
export type CallFileName = (typeof CALL_FILES)[number];

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Why the run's file `name` isn't a regular file of its own, or undefined. One not written yet is fine. */
function ownFileProblem(runDir: string, name: string): string | undefined {
  const path = join(runDir, name);
  try {
    lstatSync(path);
  } catch {
    return undefined;
  }
  return containedFile(runDir, path) === undefined ? `${name} is not a file of this run` : undefined;
}

/** Why the run's `events.ndjson` isn't a regular file of its own, or undefined. */
export function eventsProblem(runDir: string): string | undefined {
  return ownFileProblem(runDir, EVENTS_FILE);
}

/** Why a follow can't read the run: its `events.ndjson` or its `STATUS` isn't a regular file of its own. */
export function followProblem(runDir: string): string | undefined {
  return eventsProblem(runDir) ?? ownFileProblem(runDir, STATUS_FILE);
}

/** Every registered repository, each with `problem` when its `.sail/` no longer exists, and the registry's problems. */
export function repos(registryDir: string): { repos: Repo[]; problems: RegistryProblem[] } {
  const { entries, problems } = readRegistry(registryDir);
  return {
    repos: entries.map((entry) =>
      existsSync(entry.sailDir) ? entry : { ...entry, problem: `${entry.sailDir} no longer exists` },
    ),
    problems,
  };
}

/** The valid entry registered as `name`. */
export function findRepo(registryDir: string, name: string): RegistryEntry | undefined {
  return readRegistry(registryDir).entries.find((entry) => entry.name === name);
}

const STATUS_FILE = 'STATUS';

/** The files a listing reads from a run. */
const LISTED_FILES = [RUN_HEADER_FILE, STATUS_FILE, 'summary.json'];

/** Which of the files a listing reads aren't the run's own regular files, or undefined when all are. */
function strayFiles(dir: string): string | undefined {
  const stray = LISTED_FILES.filter((name) => {
    try {
      lstatSync(join(dir, name));
    } catch {
      return false;
    }
    return containedFile(dir, join(dir, name)) === undefined;
  });
  return stray.length === 0 ? undefined : `${stray.join(', ')}: not a file of this run, so nothing of it is read`;
}

/** Why the cost report can't read the run: a file a listing reads, or its `events.ndjson`, isn't its own. */
export function costProblem(dir: string): string | undefined {
  return strayFiles(dir) ?? eventsProblem(dir);
}

/**
 * The run's `summary.json` as the page reads it: the summary, or the problem with the file. A run with no file has
 * neither. One that isn't a `sail.summary.v1` is not passed on, since the page reads a summary by its shape (review R1-1).
 */
export function readSummary(dir: string): { summary?: Summary; problem?: string } {
  const file = join(dir, 'summary.json');
  if (!existsSync(file)) return {};
  try {
    const data: unknown = JSON.parse(readFileSync(file, 'utf8'));
    const issues = validateDocument('sail.summary.v1', data);
    if (issues.length === 0) return { summary: data as Summary };
    const first = issues[0];
    return { problem: `summary.json is not a sail.summary.v1: ${first?.path ?? ''} ${first?.message ?? ''}`.trim() };
  } catch (error) {
    return { problem: `${file} can't be read: ${messageOf(error)}` };
  }
}

/** The titles read so far, by file: an intake's output is written once, so a title read is never read again. */
const intakeTitles = new Map<string, string>();

/**
 * The title the run's built-in intake wrote: the `title` of its `pr.json`, its `tick.json`, or its `ticket.json`, which a seeded run
 * holds as a copy. Undefined while the file isn't written, isn't a regular file of the run, or names no title.
 */
export function intakeTitle(dir: string, kind: Source['kind']): string | undefined {
  const name = kind === 'pr' ? 'pr.json' : kind === 'tick' ? 'tick.json' : 'ticket.json';
  const file = join(callPaths(dir, INTAKE_INDEX, INTAKE_STAGE, 1).out, name);
  const known = intakeTitles.get(file);
  if (known !== undefined) return known;
  const real = containedFile(dir, file);
  if (real === undefined) return undefined;
  try {
    const title = (JSON.parse(readFileSync(real, 'utf8')) as { title?: unknown } | null)?.title;
    if (typeof title !== 'string' || title.trim() === '') return undefined;
    intakeTitles.set(file, title);
    return title;
  } catch {
    // A file still being written, or not JSON, names no title yet.
    return undefined;
  }
}

/** The ticket keys read so far, by file, as the titles are. */
const intakeTicketKeys = new Map<string, string>();

/** The `ticketKey` the run's `pr` intake recorded in its `pr.json`, or undefined while there is none or the file isn't the run's own. */
export function intakeTicketKey(dir: string): string | undefined {
  const file = join(callPaths(dir, INTAKE_INDEX, INTAKE_STAGE, 1).out, 'pr.json');
  const known = intakeTicketKeys.get(file);
  if (known !== undefined) return known;
  const real = containedFile(dir, file);
  if (real === undefined) return undefined;
  try {
    const key = (JSON.parse(readFileSync(real, 'utf8')) as { ticketKey?: unknown } | null)?.ticketKey;
    if (typeof key !== 'string' || key === '') return undefined;
    intakeTicketKeys.set(file, key);
    return key;
  } catch {
    return undefined;
  }
}

/** What an ended run's events held, by file: a merge stays known, and an answer of none holds while the file keeps its size and time. */
const mergedRuns = new Map<string, { merged: boolean; size: number; mtimeMs: number }>();

/** Whether the run's `events.ndjson`, its own regular file, holds a `codehost:merged` event. */
export function mergedRun(dir: string): boolean {
  if (eventsProblem(dir) !== undefined) return false;
  const file = join(dir, EVENTS_FILE);
  try {
    const { size, mtimeMs } = statSync(file);
    const known = mergedRuns.get(file);
    if (known !== undefined && (known.merged || (known.size === size && known.mtimeMs === mtimeMs)))
      return known.merged;
    const merged = foldRunCost(readFileSync(file, 'utf8')).merged.length > 0;
    mergedRuns.set(file, { merged, size, mtimeMs });
    return merged;
  } catch {
    return false;
  }
}

/**
 * What an index pass keeps of the runs that ended, by repository (`sailDir`) and run directory: the listing and the
 * item a pass built, with the print of the run's `STATUS` and `summary.json` it was read under. One caller owns it, and
 * nobody changes an entry or the item in it.
 */
export type RunCache = Map<string, Map<string, { print: string; listing: RunListing; item: RunItem }>>;

/** `size:mtimeMs:ino` of the run's `STATUS` and `summary.json` by `lstat`, `absent` for one that isn't there. */
function runPrint(dir: string): string {
  return ['STATUS', 'summary.json']
    .map((name) => {
      try {
        const { size, mtimeMs, ino } = lstatSync(join(dir, name));
        return `${size}:${mtimeMs}:${ino}`;
      } catch {
        return 'absent';
      }
    })
    .join(' ');
}

/**
 * The repository's runs in `listRuns()` order, each with its header's source and its parsed `summary.json`. A run whose
 * `run.json`, `STATUS` or `summary.json` links out of it, or isn't a regular file, is listed by id and problem alone.
 * With a `cache`, a run that ended (`completed` or `failed`) is read once and kept until the print of its `STATUS` or
 * `summary.json` moves, and leaves the cache with its run directory.
 */
export function runItems(entry: RegistryEntry, cache?: RunCache): RunItem[] {
  if (!existsSync(entry.sailDir)) {
    cache?.delete(entry.sailDir);
    return [];
  }
  const refused = new Set<string>();
  const refuse = (dir: string) => {
    const problem = strayFiles(dir);
    if (problem !== undefined) refused.add(dir);
    return problem;
  };
  const kept = cache?.get(entry.sailDir);
  const next: NonNullable<ReturnType<NonNullable<typeof cache>['get']>> = new Map();
  const prints = new Map<string, string>();
  const known = (dir: string): RunListing | undefined => {
    const print = runPrint(dir);
    prints.set(dir, print);
    const hit = kept?.get(dir);
    if (hit === undefined || hit.print !== print) return undefined;
    next.set(dir, hit);
    return hit.listing;
  };
  const listed = listRuns(entry.sailDir, refuse, cache === undefined ? undefined : known);
  const items = listed.map((each) => {
    const hit = next.get(each.dir);
    if (hit !== undefined) return hit.item;
    const item = buildItem(each, refused.has(each.dir));
    const ended = each.status?.status;
    const print = prints.get(each.dir);
    if (cache !== undefined && print !== undefined && (ended === 'completed' || ended === 'failed')) {
      next.set(each.dir, { print, listing: each, item });
    }
    return item;
  });
  cache?.set(entry.sailDir, next);
  return items;
}

/** One run as the dashboard lists it, read from its files unless `stray` says they aren't its own. */
function buildItem({ dir, ...listed }: RunListing, stray: boolean): RunItem {
  const item: RunItem = { ...listed, summary: null };
  if (stray) return item;
  const problems = listed.problem === undefined ? [] : [listed.problem];
  try {
    item.source = readRunHeader(dir).source;
  } catch {
    // listRuns() has already said why the header can't be read.
  }
  const read = readSummary(dir);
  if (read.summary !== undefined) item.summary = read.summary;
  if (read.problem !== undefined) problems.push(read.problem);
  if (problems.length > 0) item.problem = problems.join('; ');
  if (item.source !== undefined && item.summary?.ticket === undefined) {
    const title = intakeTitle(dir, item.source.kind);
    if (title !== undefined) item.title = title;
  }
  const ofTicket =
    item.source?.kind === 'ticket'
      ? item.source.ticketKey
      : item.source?.kind === 'pr'
        ? intakeTicketKey(dir)
        : undefined;
  if (ofTicket !== undefined) item.ofTicket = ofTicket;
  const ended = item.status?.status;
  if ((ended === 'completed' || ended === 'failed') && mergedRun(dir)) item.merged = true;
  return item;
}

/**
 * Every repository with its runs and its queues, each queue with its watch state (src/dashboard/watch-state.ts). A repository whose runs can't be listed has none, nor any queue, and
 * a problem that says why.
 */
export function index(registryDir: string, cache?: RunCache): IndexRepo[] {
  const listed = repos(registryDir).repos;
  if (cache !== undefined) {
    const names = new Set(listed.map((repo) => repo.sailDir));
    for (const key of [...cache.keys()]) if (!names.has(key)) cache.delete(key);
  }
  return listed.map((repo) => {
    try {
      const read = repoWatcher(repo);
      const { watcher } = read;
      const watching =
        watcher?.sailDir === repo.sailDir
          ? { watching: { pid: watcher.pid, workflows: read.set.map((each) => each.workflow) } }
          : {};
      const runs = runItems(repo, cache);
      const queues = offeredQueues(repo, runs, read).map((view) => ({
        ...view,
        watch: queueWatch(workflowWatch(repo, view.workflow, read)),
      }));
      return {
        ...repo,
        runs,
        queues,
        offers: repoOffers(repo, queues, watching.watching?.workflows ?? [], runs),
        ...watching,
      };
    } catch (error) {
      cache?.delete(repo.sailDir);
      return {
        ...repo,
        runs: [],
        queues: [],
        offers: { ...repoOffers(repo, [], []), workflows: {} },
        problem: `its runs can't be listed: ${messageOf(error)}`,
      };
    }
  });
}

/** The directory of run `runId` in the repository, or why there is none. */
export function findRunDir(entry: RegistryEntry, runId: string): string | { missing: string } {
  const missing = { missing: `no run '${runId}' in ${entry.name}` };
  if (!isPlainName(runId)) return missing;
  const runs = runsDir(entry.sailDir);
  const dir = join(runs, runId);
  if (!existsSync(join(dir, RUN_HEADER_FILE)) || !inside(runs, dir)) return missing;
  return dir;
}

const CALL_ENDS = new Set(['intake:end', 'stage:end', 'step:end']);
const CALL_STARTS = new Set(['intake:start', 'stage:start', 'step:start']);

/**
 * File `name` of a call's try that has started and not ended: `NN-<stage>/call-<n>/`, or `try-<t>/` below it for a later
 * try. For a step key `stage#n/step` it is `call-<n>/steps/<index>-<step>/`, with the `index` its `step:start` named.
 * No end points at it yet, so the directory is found from the key, by the layout src/engine/call-dir.ts writes: the records sit beside `out/`, the call's `$STAGE_OUT`.
 */
function runningFile(
  runDir: string,
  key: string,
  tryNumber: number,
  index: number | undefined,
  name: string,
): string | undefined {
  const match = /^([^#/]+)#([1-9][0-9]*)(?:\/([^/]+))?$/.exec(key);
  if (match === null) return undefined;
  const [, stage, call, step] = match;
  if (step !== undefined && (index === undefined || !isPlainName(step))) return undefined;
  const stageDir = readdirSync(runDir).find(
    (entry) => /^[0-9]{2,}-/.test(entry) && entry.replace(/^[0-9]+-/, '') === stage,
  );
  if (stageDir === undefined) return undefined;
  const tries = tryNumber > 1 ? [`try-${tryNumber}`] : [];
  const where = step === undefined ? [`call-${call}`] : [`call-${call}`, 'steps', `${index}-${step}`];
  const file = join(runDir, stageDir, ...where, ...tries, name);
  return inside(runDir, file) ? file : undefined;
}

/** Whether `resultPath` is a run-relative path to a `result.json`, with no way up. */
function plainResultPath(resultPath: string): boolean {
  if (isAbsolute(resultPath) || !resultPath.endsWith('/result.json')) return false;
  return resultPath.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

/**
 * File `name` of the call or step `key`, found beside the `result.json` the last `intake:end`, `stage:end` or `step:end`
 * with that key points at. One whose last `intake:start`, `stage:start` or `step:start` came after that end is running,
 * and its file is the running try's (review R3-2). It must exist and lie inside the run directory.
 */
export function callFile(runDir: string, key: string, name: string): string | { missing: string } {
  const missing = { missing: `no ${name} for '${key}'` };
  if (!(CALL_FILES as readonly string[]).includes(name)) return missing;
  const unread = eventsProblem(runDir);
  if (unread !== undefined) return { missing: unread };
  let resultPath: string | undefined;
  let running: { tryNumber: number; index?: number } | undefined;
  try {
    for (const event of readEvents(runDir)) {
      const fields = event as { key?: unknown; resultPath?: unknown; try?: unknown; index?: unknown };
      if (fields.key !== key) continue;
      if (CALL_ENDS.has(event.type) && typeof fields.resultPath === 'string') {
        resultPath = fields.resultPath;
        running = undefined;
      } else if (CALL_STARTS.has(event.type)) {
        const tryNumber = typeof fields.try === 'number' && Number.isInteger(fields.try) ? fields.try : 1;
        const index = event.type === 'step:start' ? fields.index : undefined;
        running = {
          tryNumber,
          ...(typeof index === 'number' && Number.isInteger(index) && index >= 1 ? { index } : {}),
        };
      }
    }
  } catch (error) {
    return { missing: `the events of this run can't be read: ${messageOf(error)}` };
  }
  if (running !== undefined) return runningFile(runDir, key, running.tryNumber, running.index, name) ?? missing;
  if (resultPath === undefined || !plainResultPath(resultPath)) return missing;
  const file = join(runDir, dirname(resultPath), name);
  return inside(runDir, file) ? file : missing;
}
