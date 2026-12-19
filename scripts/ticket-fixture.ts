// Generates the dashboard's ticket fixture, `test/fixtures/dashboard/ticket/`: the four runs of one ticket, `FAKE-7001`,
// that the ticket view shows: a groom run, a factory run, and two review runs of the pull request the factory opened,
// the second of which merged it. Each run is derived from the recorded FAKE-3 run (`run.json`, `summary.json`,
// `events.ndjson` and `journal.ndjson`, no call directories but a review's intake `pr.json`) with its run id, ticket key,
// title, workflow, times, source, ending and cost rewritten. Nothing is read from the clock or the machine: the same
// call writes the same bytes anywhere, which `test/dashboard/fixtures.test.ts` holds the committed folder to.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const BASE = join(import.meta.dir, '..', 'test', 'fixtures', 'dashboard', 'beta', 'FAKE-3-01M39H4ZW0S46MV303CFX3T4PY');
const BASE_ID = 'FAKE-3-01M39H4ZW0S46MV303CFX3T4PY';
const BASE_TITLE = 'Escape <b>this</b> & "that"';
const BASE_START = Date.parse('2026-09-24T11:00:00.700Z');
const BASE_SPAN_MS = 6200;

export const TICKET_KEY = 'FAKE-7001';
export const TICKET_TITLE = 'Greet in the reader’s language when LANG is set';
const HEAD_SHAS = ['3f1c9a07d2b84e65a0c1f7d93b8e2a46c5d07e18', '8a2e5c41b97d03f6e1a4c8d2750b9f3e6a1d4c27'];
const MERGE_SHA = 'c4d7e1a9025b6f38a1e0d9c7b4f25a68e3c1d097';

export interface Plan {
  runId: string;
  workflow: string;
  /** The pull request's head sha, for a run of a pull request. */
  headSha?: string;
  status: 'completed' | 'failed';
  reason?: string;
  message?: string;
  startedAt: number;
  durationMs: number;
  costUsd: number;
  merges?: boolean;
}

/** The four runs, oldest first. */
export const TICKET_PLANS: Plan[] = [
  {
    runId: `${TICKET_KEY}-01M7T000TRACK0000000000000`,
    workflow: 'groom',
    status: 'completed',
    startedAt: Date.parse('2026-09-30T09:00:00.000Z'),
    durationMs: 252_000,
    costUsd: 0.4,
  },
  {
    runId: `${TICKET_KEY}-01M7T001TRACK0000000000000`,
    workflow: 'ticket-to-pr',
    status: 'completed',
    startedAt: Date.parse('2026-09-30T09:20:00.000Z'),
    durationMs: 1_865_000,
    costUsd: 2.15,
  },
  {
    runId: 'pr-71-01M7T002TRACK0000000000000',
    workflow: 'review',
    headSha: HEAD_SHAS[0] ?? '',
    status: 'failed',
    reason: 'workflow_failed',
    message: 'handed back: tests failed',
    startedAt: Date.parse('2026-09-30T10:10:00.000Z'),
    durationMs: 750_000,
    costUsd: 1.05,
  },
  {
    runId: 'pr-71-01M7T003TRACK0000000000000',
    workflow: 'review',
    headSha: HEAD_SHAS[1] ?? '',
    status: 'completed',
    startedAt: Date.parse('2026-09-30T11:00:00.000Z'),
    durationMs: 543_000,
    costUsd: 0.8,
    merges: true,
  },
];

/** What a ticket's runs are about: its key and title, and the pull request its review runs read. */
export interface Subject {
  key: string;
  title: string;
  prNumber: number;
  prUrl: string;
  prBranch: string;
  prBody: string;
  /** The `sha` a merged run's `codehost:merged` names. */
  mergeSha: string;
}

const TICKET_SUBJECT: Subject = {
  key: TICKET_KEY,
  title: TICKET_TITLE,
  prNumber: 71,
  prUrl: 'https://example.com/fixture/pull/71',
  prBranch: `sail/${TICKET_KEY}-greet-in-the-readers-language`,
  prBody: 'Greets in the reader’s language.',
  mergeSha: MERGE_SHA,
};

const iso = (ms: number) => new Date(ms).toISOString();
const read = (file: string) => readFileSync(join(BASE, file), 'utf8');
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const BASE_TITLE_JSON = JSON.stringify(BASE_TITLE).slice(1, -1);
const BASE_NAMES = new RegExp(`${literal(BASE_ID)}|${literal(BASE_TITLE_JSON)}|FAKE-3(?!\\d)`, 'g');

/** `text` with the base run's id, key, title and workflow changed to the plan's. */
function rename(text: string, plan: Plan, subject: Subject): string {
  const title = JSON.stringify(subject.title).slice(1, -1);
  const renamed = text.replace(BASE_NAMES, (name) =>
    name === BASE_ID ? plan.runId : name === BASE_TITLE_JSON ? title : subject.key,
  );
  return plan.workflow === 'ticket-to-pr' ? renamed : renamed.replaceAll('ticket-to-pr', plan.workflow);
}

const sourceOf = (plan: Plan, subject: Subject, forced: boolean) => {
  const head =
    plan.headSha === undefined
      ? { kind: 'ticket', ticketKey: subject.key }
      : { kind: 'pr', number: subject.prNumber, headSha: plan.headSha };
  return forced ? { ...head, via: 'cli', forced: [] } : { ...head, via: 'cli' };
};

function shifted(ts: string, plan: Plan): string {
  const offset = Date.parse(ts) - BASE_START;
  return iso(plan.startedAt + Math.round((offset * plan.durationMs) / BASE_SPAN_MS));
}

function eventsOf(plan: Plan, subject: Subject): string {
  const out: Record<string, unknown>[] = [];
  for (const line of read('events.ndjson').trimEnd().split('\n')) {
    const event = JSON.parse(rename(line, plan, subject)) as Record<string, unknown>;
    event.ts = shifted(String(event.ts), plan);
    if (event.type === 'run:start') event.source = sourceOf(plan, subject, true);
    if (event.type === 'run:end') {
      event.status = plan.status;
      delete event.stopReason;
      delete event.message;
      if (plan.reason !== undefined) {
        event.stopReason = plan.reason;
        event.message = plan.message;
      }
      if (plan.merges) {
        out.push({
          seq: 0,
          ts: event.ts,
          type: 'codehost:merged',
          runId: plan.runId,
          number: subject.prNumber,
          method: 'squash',
          sha: subject.mergeSha,
        });
      }
    }
    out.push(event);
  }
  return `${out.map((event, at) => JSON.stringify({ ...event, seq: at + 1 })).join('\n')}\n`;
}

function summaryOf(plan: Plan, subject: Subject): string {
  const summary = JSON.parse(rename(read('summary.json'), plan, subject)) as Record<string, unknown> & {
    totals: { usage: { costUsd: number }; budget: { maxUsd: number; usedPct: number } };
  };
  summary.workflow = `${plan.workflow}@1`;
  summary.source = sourceOf(plan, subject, false);
  if (plan.headSha === undefined)
    summary.ticket = { ticketKey: subject.key, title: subject.title, url: `fake://tickets/${subject.key}` };
  else delete summary.ticket;
  summary.status = plan.status;
  for (const field of ['stopReason', 'message']) delete summary[field];
  summary.startedAt = iso(plan.startedAt);
  summary.endedAt = iso(plan.startedAt + plan.durationMs);
  summary.durationMs = plan.durationMs;
  if (plan.reason !== undefined) {
    summary.stopReason = plan.reason;
    summary.message = plan.message;
  }
  summary.totals.usage.costUsd = plan.costUsd;
  summary.totals.budget = { maxUsd: 25, usedPct: Math.round((plan.costUsd / 25) * 1000) / 10 };
  return `${JSON.stringify(summary, null, 2)}\n`;
}

function headerOf(plan: Plan, subject: Subject): string {
  const header = JSON.parse(rename(read('run.json'), plan, subject)) as Record<string, unknown>;
  header.startedAt = iso(plan.startedAt);
  header.source = sourceOf(plan, subject, true);
  if (plan.headSha !== undefined) {
    delete header.claim;
    header.intake = {
      name: 'pr',
      origin: 'builtin',
      output: 'PrInput',
      produces: ['pr.json', 'diff.patch', 'brief.md'],
    };
  }
  return `${JSON.stringify(header, null, 2)}\n`;
}

function prOf(plan: Plan, subject: Subject): string {
  return `${JSON.stringify(
    {
      number: subject.prNumber,
      url: subject.prUrl,
      title: subject.title,
      body: subject.prBody,
      author: 'sail',
      base: 'staging',
      head: subject.prBranch,
      headSha: plan.headSha,
      baseSha: '4203211311dad98c507528d05a25fff53b821b31',
      draft: false,
      labels: ['sail'],
      comments: [],
      ticketKey: subject.key,
    },
    null,
    2,
  )}\n`;
}

/**
 * Writes the run directories of `plans` about `subject` into `outDir`, each derived from the recorded FAKE-3 run. A
 * run's journal is `journalOf(plan)`, the base's renamed when it gives none. Gives the files written, relative to `outDir`.
 */
export function writeRuns(
  outDir: string,
  subject: Subject,
  plans: readonly Plan[],
  journalOf: (plan: Plan) => string | undefined = () => undefined,
): string[] {
  const written: string[] = [];
  const put = (file: string, text: string) => {
    const path = join(outDir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
    written.push(file);
  };
  for (const plan of plans) {
    put(`${plan.runId}/run.json`, headerOf(plan, subject));
    put(`${plan.runId}/STATUS`, plan.reason === undefined ? `${plan.status}\n` : `${plan.status} ${plan.reason}\n`);
    put(`${plan.runId}/summary.json`, summaryOf(plan, subject));
    put(`${plan.runId}/events.ndjson`, eventsOf(plan, subject));
    put(`${plan.runId}/journal.ndjson`, journalOf(plan) ?? rename(read('journal.ndjson'), plan, subject));
    if (plan.headSha !== undefined) put(`${plan.runId}/00-intake/call-1/out/pr.json`, prOf(plan, subject));
  }
  return written;
}

/** Writes the ticket fixture's four run directories into `outDir`. Gives the files it wrote, relative to it, in order. */
export function writeTicketFixture(outDir: string): string[] {
  return writeRuns(outDir, TICKET_SUBJECT, TICKET_PLANS);
}

if (import.meta.main) {
  const out = process.argv[2];
  if (out === undefined) throw new Error('usage: bun scripts/ticket-fixture.ts <outDir>');
  for (const file of writeTicketFixture(out)) console.log(file);
}
