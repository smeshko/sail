// Lists the `needs-human` tickets (through `sail port ticket-source list --label needs-human`, less the completed and
// canceled) and pull requests (`sail port codehost list-designated needs-human`), reads each one's comments, finds its
// runs in the runs folder, and prints `{ item, waiting }`: the untriaged item whose last run is oldest, and how many
// are untriaged. Writes trail.md. A list that fails exits 1; an item that can't be read is skipped, said on stderr.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { needsHuman, renamedLabels } from '../../../../lib/repository.mjs';
import {
  designationLabels,
  oldestFirst,
  readRuns,
  requeueAllowed,
  requeuedBefore,
  runsFolder,
  runsOf,
  sourceNames,
  untriaged,
} from '../../triage.mjs';

const out = process.env.STAGE_OUT;
const TEXT_LIMIT = 4000;
const NEEDS_HUMAN = needsHuman();
const LABELS = designationLabels(renamedLabels());

/** Runs `sail port …` with `input` on stdin: its stdout, or an error naming the failed call. */
function port(args, input) {
  const result = spawnSync('sail', ['port', ...args], {
    encoding: 'utf8',
    input: input ?? '',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0)
    throw new Error(
      `sail port ${args.join(' ')}: ${(result.stderr || result.error?.message || `exit ${result.status ?? result.signal}`).trim()}`,
    );
  return result.stdout;
}
const json = (args) => JSON.parse(port(args).trim().split('\n').at(-1));

/** `get()`, or null with the reason said on stderr: one unreadable item doesn't stop the rest. */
function read(describe, get) {
  try {
    return get();
  } catch (error) {
    process.stderr.write(`skipping ${describe}: ${error.message}\n`);
    return null;
  }
}

const clip = (text) => (text.length > TEXT_LIMIT ? `${text.slice(0, TEXT_LIMIT)}…` : text);
const tail = (text) => (text.length > TEXT_LIMIT ? `…${text.slice(-TEXT_LIMIT)}` : text);

try {
  const folder = runsFolder(process.env.SAIL_CONFIG);
  const runs = readRuns(folder);

  const tickets = json(['ticket-source', 'list', '--label', NEEDS_HUMAN]).filter(
    (t) => t.state.type !== 'completed' && t.state.type !== 'canceled',
  );
  const prs = json(['codehost', 'list-designated', NEEDS_HUMAN]);

  const candidates = [];
  const consider = (item, description, comments) => {
    const mine = runsOf(item, runs, comments);
    const last = mine.filter((r) => sourceNames(item, r)).at(-1);
    const lastRun = last
      ? { runId: last.runId, workflow: last.workflow, status: last.status, stopReason: last.stopReason ?? null }
      : null;
    if (!untriaged({ comments, lastRun })) return;
    candidates.push({
      item: {
        ...item,
        lastRun,
        label: lastRun ? (LABELS[lastRun.workflow] ?? null) : null,
        requeueAllowed: requeueAllowed(lastRun),
        requeuedBefore: requeuedBefore(comments),
      },
      description,
      comments,
      runs: mine,
    });
  };
  for (const t of tickets) {
    const full = read(`ticket ${t.ticketKey}`, () => json(['ticket-source', 'get', t.ticketKey]));
    if (full === null) continue;
    consider(
      { kind: 'ticket', ref: t.ticketKey, title: t.title, url: t.url, stateType: t.state.type },
      full.description ?? '',
      full.comments ?? [],
    );
  }
  for (const p of prs) {
    const full = read(`pull request ${p.number}`, () => json(['codehost', 'get-pull-request', String(p.number)]));
    if (full === null) continue;
    consider(
      { kind: 'pr', ref: String(p.number), title: p.title, url: p.url, stateType: null },
      full.body ?? '',
      full.comments ?? [],
    );
  }

  const first = oldestFirst(candidates.map((c) => c.item))[0];
  if (first === undefined) {
    writeFileSync(join(out, 'trail.md'), `Nothing at ${NEEDS_HUMAN} is waiting to be triaged.\n`);
    console.log(JSON.stringify({ item: null, waiting: 0 }));
    process.exit(0);
  }
  const chosen = candidates.find((c) => c.item === first);

  const passages = [];
  const passage = (text, source) => passages.push({ text, source }) - 1;
  const ref = first.kind === 'ticket' ? `ticket ${first.ref}` : `pull request ${first.ref}`;
  const slots = {
    title: passage(first.title, `${ref}, title`),
    description: passage(chosen.description || '(none)', `${ref}, description`),
    comments: chosen.comments.map((c, i) => passage(c.body, `${ref}, comment ${i + 1} by ${c.author}`)),
  };
  /** A file beside a call's result.json, when its summary entry names one inside the run directory. */
  const besideResult = (run, call, name) => {
    if (!folder || typeof call.resultPath !== 'string' || call.resultPath.includes('..')) return null;
    try {
      return readFileSync(join(folder, run.runId, dirname(call.resultPath), name), 'utf8');
    } catch {
      return null;
    }
  };
  /** A call's result.json: the engine keeps a call's errors, output and blocked reason there, not in summary.json. */
  const resultOf = (run, call) => {
    const text = besideResult(run, call, 'result.json');
    if (text === null) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  };

  // The runs: sail's own facts (status, stop reason, a call's key and outcome) as plain lines, and every text a run
  // holds (its message, errors, a blocked reason, outputs and logs) as untrusted input, since tests, tools and agents
  // that read the ticket wrote it. A number in `runLines` is the slot of a passage.
  const runLines = [];
  for (const run of chosen.runs) {
    const from = (what) => `run ${run.runId}, ${what}`;
    runLines.push(`### ${run.runId}`, '', `- workflow: ${run.workflow}`, `- status: ${run.status}`);
    runLines.push(`- stop reason: ${run.stopReason ?? 'none'}`, '');
    if (run.message) runLines.push(passage(clip(run.message), from('message')), '');
    for (const call of run.calls) {
      const result = resultOf(run, call);
      if (call.outcome === 'error' || call.outcome === 'failed' || call.outcome === 'blocked') {
        runLines.push(`- ${call.key}: ${call.outcome}`, '');
        for (const e of result?.errors ?? [])
          runLines.push(
            passage(`${e.reason ?? 'error'}: ${clip(String(e.message ?? ''))}`, from(`${call.key}, error`)),
            '',
          );
        if (call.outcome === 'blocked' && result?.reason)
          runLines.push(passage(clip(String(result.reason)), from(`${call.key}, blocked reason`)), '');
        if (call.outcome === 'failed' && result?.output !== undefined && result.output !== null)
          runLines.push(passage(clip(JSON.stringify(result.output)), from(`${call.key}, output`)), '');
        const stderr = call.outcome === 'blocked' ? null : besideResult(run, call, 'stderr.log');
        if (stderr?.trim()) runLines.push(passage(tail(stderr.trimEnd()), from(`${call.key}, stderr`)), '');
      }
      if (call.key.startsWith('judge#') && result?.output !== undefined)
        runLines.push(
          `- ${call.key}: ${call.outcome}`,
          '',
          passage(clip(JSON.stringify(result.output)), from(`${call.key}, output`)),
          '',
        );
    }
  }

  const wrapped = JSON.parse(
    port(['render', '--untrusted', '--each'], JSON.stringify(passages)).trim().split('\n').at(-1),
  );
  const lines = [
    `# ${ref}`,
    '',
    `Left at ${NEEDS_HUMAN}.`,
    '',
    '## Title',
    '',
    wrapped[slots.title],
    '',
    '## Description',
    '',
    wrapped[slots.description],
    '',
    '## Comments',
    '',
    ...(slots.comments.length === 0 ? ['None.', ''] : slots.comments.flatMap((slot) => [wrapped[slot], ''])),
    '## Runs',
    '',
  ];
  if (chosen.runs.length === 0)
    lines.push('No run of this item could be read in the runs folder: it may have been cleaned.', '');
  lines.push(...runLines.map((line) => (typeof line === 'number' ? wrapped[line] : line)));
  writeFileSync(join(out, 'trail.md'), `${lines.join('\n')}\n`);
  console.log(JSON.stringify({ item: first, waiting: candidates.length }));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
}
