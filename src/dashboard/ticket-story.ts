// What a ticket's runs decided or did, read from their journals for the ticket view: one line per run, and the questions
// groom put to a person with how each was settled. The page can't read files, so the server folds the story and the page
// fetches it. A run's line is chosen by the stages its journal holds, never by its workflow's name, so a suffixed or a
// repository's own workflow still reads; a run whose journal holds none of them has no line.
import { join } from 'node:path';
import { type JournalEntry, readJournal } from '../engine/journal';
import type { RegistryEntry } from '../watch/registry';
import { containedFile, findRunDir, runItems } from './files';

export interface StoryQuestion {
  /** The question, as groom asked it. */
  ask: string;
  /** The groom run that asked it. */
  runId: string;
  /** `ruled` when the next groom run's rulings answered it, else `open`. */
  settled: 'ruled' | 'open';
}

export interface TicketStory {
  ticketKey: string;
  /** One line per run that has one, by run id. */
  lines: Record<string, string>;
  questions: StoryQuestion[];
}

/** One run of the ticket as the fold reads it. */
export interface StoryRun {
  runId: string;
  startedAt?: string;
  /** The stop reason of a run that ended without completing. */
  stopReason?: string;
  entries: JournalEntry[];
}

/** The longest line, in characters. */
export const LINE_MAX = 240;

type Fields = Record<string, unknown>;
const fields = (value: unknown): Fields => (typeof value === 'object' && value !== null ? (value as Fields) : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The output of the highest-numbered call of `stage` that ended, or undefined when none did. */
function lastOutput(entries: JournalEntry[], stage: string): Fields | undefined {
  const calls = entries.filter((entry) => entry.stage === stage && entry.step === undefined);
  const last = calls.reduce<JournalEntry | undefined>(
    (best, each) => (best === undefined || each.call > best.call ? each : best),
    undefined,
  );
  return last === undefined ? undefined : fields(last.output);
}

const has = (entries: JournalEntry[], stage: string): boolean => entries.some((entry) => entry.stage === stage);

/** `text` up to its first `. `, or all of it. */
const firstSentence = (text: string): string => {
  const end = text.indexOf('. ');
  return (end < 0 ? text : text.slice(0, end + 1)).trim();
};

/** `line` cut at a word to fit `LINE_MAX`, ending in an ellipsis. */
function clamp(line: string): string {
  if (line.length <= LINE_MAX) return line;
  const cut = line.slice(0, LINE_MAX - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > 0 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

function groomLine(entries: JournalEntry[]): string | undefined {
  const summary = str(lastOutput(entries, 'decide')?.summary);
  if (summary === undefined) return undefined;
  const verdict = str(lastOutput(entries, 'worth')?.verdict);
  const sentence = firstSentence(summary);
  return verdict === undefined ? sentence : `${verdict}: ${sentence}`;
}

function factoryLine(entries: JournalEntry[]): string | undefined {
  const calls = entries
    .filter((entry) => entry.stage === 'implement' && entry.step === undefined)
    .sort((a, b) => a.call - b.call);
  const planned = list(fields(fields(lastOutput(entries, 'load-plan')).plan).tasks).length;
  // An implement that reports no tasks, with no plan to count, says nothing a line could: the run shows its outcome alone.
  if (planned === 0 && !calls.some((entry) => Array.isArray(fields(entry.output).tasks))) return undefined;
  const implemented = calls.map((entry) => list(fields(entry.output).tasks).map(fields));
  const done = new Set(implemented.flat().flatMap((task) => (str(task.id) === undefined ? [] : [str(task.id)])));
  const count = planned > 0 ? planned : done.size;
  // A task that changed no file reports a null commit, so the range runs between the tasks that made one.
  const commits = implemented.flat().flatMap((task) => {
    const commit = str(task.commit)?.slice(0, 8);
    return commit === undefined ? [] : [commit];
  });
  const first = commits[0];
  const last = commits.at(-1);
  const range = first === undefined || last === undefined ? '' : first === last ? `, ${first}` : `, ${first}..${last}`;
  const number = lastOutput(entries, 'open')?.number;
  const opened = typeof number === 'number' ? `, opened PR #${number}` : '';
  return `${count} ${count === 1 ? 'task' : 'tasks'}${range}${opened}`;
}

function reviewLine(entries: JournalEntry[], stopReason: string | undefined): string {
  const ids: string[] = [];
  for (const entry of entries
    .filter((each) => each.stage === 'fix' && each.step === undefined)
    .sort((a, b) => a.call - b.call)) {
    // A fix with a null commit is a finding the pass made no change for: listed, not fixed.
    for (const fix of list(fields(entry.output).fixes)) {
      if (str(fields(fix).commit) === undefined) continue;
      const id = str(fields(fix).finding);
      if (id !== undefined && !ids.includes(id)) ids.push(id);
    }
  }
  const fixed =
    ids.length === 0
      ? 'no findings fixed'
      : `${ids.length} ${ids.length === 1 ? 'finding' : 'findings'} fixed (${ids.join(', ')})`;
  return stopReason === undefined ? fixed : `${fixed}; ${stopReason}`;
}

/** The one line of what the run decided or did, or undefined when its journal holds none of the stages that say. */
export function storyLine(run: StoryRun): string | undefined {
  const { entries } = run;
  let line: string | undefined;
  if (has(entries, 'decide')) line = groomLine(entries);
  else if (has(entries, 'implement')) line = factoryLine(entries);
  else if (has(entries, 'judge') || has(entries, 'fix')) line = reviewLine(entries, run.stopReason);
  return line === undefined ? undefined : clamp(line);
}

const byStart = (a: StoryRun, b: StoryRun): number => (a.startedAt ?? '').localeCompare(b.startedAt ?? '');

/**
 * The questions a groom run put to a person: the numbered items of the `## Open questions` section its act stage's
 * comment posted, each item's first line, as the next run's rulings number them `Q1..Qn` (lib/rulings.mjs
 * `earlierQuestions`). None when the run commented none, or its comment is the ticket's URL a later try gives.
 */
function askedOf(run: StoryRun): string[] {
  const lines = (str(lastOutput(run.entries, 'act')?.comment) ?? '').split('\n');
  const heading = lines.findIndex((line) => /^## Open questions\s*$/.test(line));
  if (heading < 0) return [];
  const rest = lines.slice(heading + 1);
  const end = rest.findIndex((line) => /^## /.test(line));
  return (end < 0 ? rest : rest.slice(0, end)).flatMap((line) => {
    const item = /^\d+\. (.*)$/.exec(line)?.[1]?.trim();
    return item === undefined || item === '' ? [] : [item];
  });
}

/** The questions groom asked across `runs`, each `ruled` when the next groom run's rulings answered it at its threshold. */
export function groomQuestions(runs: StoryRun[]): StoryQuestion[] {
  const grooms = runs.filter((run) => has(run.entries, 'decide')).sort(byStart);
  return grooms.flatMap((run, at) => {
    const rulings = lastOutput(grooms[at + 1]?.entries ?? [], 'rulings');
    const threshold = typeof rulings?.threshold === 'number' ? rulings.threshold : undefined;
    const answers = list(rulings?.answers).map(fields);
    return askedOf(run).map((ask, index): StoryQuestion => {
      const answer = answers.find((each) => each.id === `Q${index + 1}`);
      const ruled =
        rulings?.asked === true &&
        threshold !== undefined &&
        typeof answer?.yes === 'number' &&
        answer.yes >= threshold;
      return { ask, runId: run.runId, settled: ruled ? 'ruled' : 'open' };
    });
  });
}

/** The story of `ticketKey` from its `runs`. */
export function foldStory(ticketKey: string, runs: StoryRun[]): TicketStory {
  const lines: Record<string, string> = {};
  for (const run of runs) {
    const line = storyLine(run);
    if (line !== undefined) lines[run.runId] = line;
  }
  return { ticketKey, lines, questions: groomQuestions(runs) };
}

/** The journal entries of the run in `dir`, none when it has no journal of its own or can't be read. */
function entriesOf(dir: string): JournalEntry[] {
  const path = join(dir, 'journal.ndjson');
  if (containedFile(dir, path) === undefined) return [];
  try {
    return readJournal(dir).entries;
  } catch {
    return [];
  }
}

/** The story of `ticketKey` in the repository, read from the journals of the runs the index lists for it. */
export function ticketStory(entry: RegistryEntry, ticketKey: string): TicketStory {
  const runs: StoryRun[] = [];
  for (const item of runItems(entry)) {
    if (item.ofTicket !== ticketKey) continue;
    const dir = findRunDir(entry, item.runId);
    const run: StoryRun = { runId: item.runId, entries: typeof dir === 'string' ? entriesOf(dir) : [] };
    const startedAt = item.startedAt ?? item.summary?.startedAt;
    if (startedAt !== undefined) run.startedAt = startedAt;
    if (item.status?.stopReason !== undefined) run.stopReason = item.status.stopReason;
    runs.push(run);
  }
  return foldStory(ticketKey, runs);
}
