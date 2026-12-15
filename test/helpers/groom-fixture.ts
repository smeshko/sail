// sail's own `.sail/` in a temporary repository, every port on its fake, so `sail FAKE-2 --workflow groom` runs the
// committed groom workflow end to end.
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJournal } from '../../src/engine/journal';
import { readEvents } from '../../src/events/consumers/ndjson';
import type { Ticket } from '../../src/ports/types';
import { seedHarness } from './fixture';
import { OWN_SAIL, writeOwnSail } from './own-sail';
import type { TempRepo } from './temp-repo';

/**
 * sail's own `.sail/` in `repo` on the fakes, with the fake Jev answering from the committed seed, from `jev` when given,
 * or absent for `false`.
 */
export function writeGroomRepo(repo: TempRepo, options: { jev?: object | false } = {}): string {
  const jev =
    options.jev === false
      ? undefined
      : (options.jev ?? JSON.parse(readFileSync(join(OWN_SAIL, 'fake', 'jev.json'), 'utf8')));
  return writeOwnSail(repo, jev === undefined ? {} : { jev });
}

/** The ticket as the fake holds it after a run: its state file, or the seed while nothing has changed it. */
export function fakeTicket(repoDir: string, ticketKey: string): Ticket {
  const state = join(repoDir, '.sail-runs', 'fake', 'tickets.json');
  const path = existsSync(state) ? state : join(repoDir, '.sail', 'fake', 'tickets.json');
  const world = JSON.parse(readFileSync(path, 'utf8')) as { tickets: Ticket[] };
  const found = world.tickets.find((ticket) => ticket.ticketKey === ticketKey);
  if (found === undefined) throw new Error(`no ticket ${ticketKey} in ${path}`);
  return found;
}

/** The directory of the repository's only run. */
export function onlyRun(repoDir: string): string {
  const runs = join(repoDir, '.sail-runs');
  const ids = readdirSync(runs).filter((name) => name !== 'fake' && name !== 'queue' && name !== 'watcher');
  if (ids.length !== 1) throw new Error(`expected one run in ${runs}, found ${ids.join(', ')}`);
  return join(runs, ids[0] as string);
}

export const GROOM_RUN = ['FAKE-2', '--workflow', 'groom'];

export const NEW_TITLE = "Show the run's total cost in sail show's footer";

/** The comment groom left on FAKE-2: its last. */
export const lastComment = (repoDir: string) => fakeTicket(repoDir, 'FAKE-2').comments.at(-1)?.body ?? '';

/** Sets the fake Jev's noul for the pair `FAKE-2:<other>`, by `other`, in the repository's seed. */
export function seedNouls(sailDir: string, answers: Record<string, number>): void {
  const path = join(sailDir, 'fake', 'jev.json');
  const seed = JSON.parse(readFileSync(path, 'utf8')) as { answers: Record<string, unknown> };
  for (const [other, noul] of Object.entries(answers)) seed.answers[`FAKE-2:${other}`] = { type: 'noul', noul };
  writeFileSync(path, `${JSON.stringify(seed, null, 2)}\n`);
}

/** Reseeds the duplicates check's answer: FAKE-1 scored `confidence`, or 0 without one. */
export function seedDuplicate(sailDir: string, confidence = 0): void {
  seedNouls(sailDir, { 'FAKE-1': confidence });
}

/** The duplicates call's journal entry. */
export function duplicatesCall(runDir: string) {
  const entry = readJournal(runDir).entries.find((each) => each.key === 'duplicates#1');
  if (entry === undefined) throw new Error('no duplicates#1 in the journal');
  return entry;
}

/** Reseeds one check's or the judge's only answer, changed by `change`. */
export function reseed(sailDir: string, stage: string, change: (output: Record<string, unknown>) => void): void {
  const [answer] = JSON.parse(readFileSync(join(sailDir, 'fake', 'harness.json'), 'utf8'))[stage];
  change(answer.output);
  seedHarness(sailDir, stage, [answer]);
}

/** The ticket keys of the ticket:labelled or ticket:unlabelled events of the run, with the label. */
export const labelEvents = (repoDir: string, type: 'ticket:labelled' | 'ticket:unlabelled') =>
  readEvents(onlyRun(repoDir))
    .filter((event) => event.type === type)
    .map((event) => (event as { label?: string }).label);

/** FAKE-2's attachments as the fake holds them, each with its bytes as text. */
export const attachedTo = (repoDir: string) =>
  (
    fakeTicket(repoDir, 'FAKE-2').attachments as { name: string; url: string; mimeType?: string; base64?: string }[]
  ).map((each) => ({ ...each, text: Buffer.from(each.base64 ?? '', 'base64').toString('utf8') }));

/** A ticket as the fake ticket source's `tickets.json` seeds it. */
export interface SeededTicket {
  ticketKey: string;
  state: { type: string; name: string };
  labels: string[];
  prerequisites?: string[];
  attachments: { name: string; url: string; content: string }[];
}

/** Changes the fake's seeded tickets before a run. */
export function seedTickets(sailDir: string, change: (tickets: SeededTicket[]) => void): void {
  const path = join(sailDir, 'fake', 'tickets.json');
  const world = JSON.parse(readFileSync(path, 'utf8')) as { tickets: SeededTicket[] };
  change(world.tickets);
  writeFileSync(path, `${JSON.stringify(world, null, 2)}\n`);
}

export const seeded = (tickets: SeededTicket[], ticketKey: string): SeededTicket => {
  const found = tickets.find((each) => each.ticketKey === ticketKey);
  if (found === undefined) throw new Error(`no seeded ${ticketKey}`);
  return found;
};

/** The candidates of the repository's only run, as `key score` pairs in order. */
export const ranked = (repoDir: string) =>
  (
    duplicatesCall(onlyRun(repoDir)).output as { candidates: { ticketKey: string; confidence: number }[] }
  ).candidates.map((each) => `${each.ticketKey} ${each.confidence}`);

export const reports = (repoDir: string) =>
  fakeTicket(repoDir, 'FAKE-2').comments.filter((each) => each.body.includes('## Actions'));

export const question = (ask: string) => ({
  ask,
  options: [
    { option: 'include', means: 'the total counts every call, reused ones too' },
    { option: 'exclude', means: 'the total counts only the calls this run made' },
  ],
  recommend: 'exclude',
  why: 'summary.json marks reused calls apart from the run its own calls',
  cites: ['src/cli/commands/show.ts:40'],
});
