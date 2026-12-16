// Files the findings in $INPUT_FINDINGS as tickets, high severity first, at most MAX_FILED of them: the rest are noted,
// and found again when the rotation returns. Before filing, `sail port jev ask` checks each finding against open tickets
// and earlier findings in bounded requests; duplicates are skipped. When Jev can't be asked, as in a repository with no
// Jev adapter, every finding is filed unchecked. A ticket gets `bug` and `groom`, so the groom workflow judges whether
// it earns its place; never the factory's designation label. Each description ends with how the problem is reached,
// where, and which run found it. Prints the FiledFindings.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { openTickets, wrapAll, excerpt, askSameWork, SAME_WORK } = await import(
  pathToFileURL(join(dirname(process.env.SAIL_CONFIG), 'lib', 'duplicates.mjs')).href
);

/** The most tickets one run files: a run that finds more has the rest again when the rotation returns. */
const MAX_FILED = 3;
const SEVERITY = { high: 0, medium: 1, low: 2 };

const { findings } = JSON.parse(readFileSync(process.env.INPUT_FINDINGS, 'utf8'));
const scratch = mkdtempSync(join(process.env.TMPDIR, 'findings-'));

/** Runs `sail port …`, with the body in a file when there is one: its one line of JSON, or the error it printed. */
function port(args, body) {
  const bodyArgs = [];
  if (body !== undefined) {
    const bodyFile = join(scratch, 'body.md');
    writeFileSync(bodyFile, body);
    bodyArgs.push('--body-file', bodyFile);
  }
  const result = spawnSync('sail', ['port', ...args, ...bodyArgs], { encoding: 'utf8' });
  if (result.status === 0) return { answer: JSON.parse(result.stdout.trim().split('\n').at(-1)) };
  return { error: (result.stderr || result.error?.message || `exit ${result.status}`).trim() };
}

/**
 * Open and earlier batch twins for each follow-up: requests bounded by questions and UTF-8 bytes. Throws when the
 * tickets can't be listed or Jev can't be asked, and the caller files unchecked.
 */
function duplicatesOf(candidates) {
  const open = openTickets();
  if (candidates.length === 0 || (open.length === 0 && candidates.length < 2)) return new Map();
  const passages = [
    ...candidates.flatMap((each, index) => [
      { text: excerpt(each.title), source: `follow-up ${index + 1}, title` },
      { text: excerpt(each.description), source: `follow-up ${index + 1}, description` },
    ]),
    ...open.flatMap((ticket) => [
      { text: excerpt(ticket.title), source: `ticket ${ticket.ticketKey}, title` },
      { text: excerpt(ticket.description || '(none)'), source: `ticket ${ticket.ticketKey}, description` },
    ]),
  ];
  const wrapped = wrapAll(passages);
  let next = 0;
  const entry = () => ({ title: wrapped[next++], description: wrapped[next++] });
  const state = {
    followUps: Object.fromEntries(candidates.map((_, index) => [`follow-up-${index + 1}`, entry()])),
    tickets: Object.fromEntries(open.map((ticket) => [ticket.ticketKey, entry()])),
  };
  const pairs = [];
  candidates.forEach((_, index) => {
    const a = `follow-up-${index + 1}`;
    for (const ticket of open)
      pairs.push({ name: `${a}:${ticket.ticketKey}`, a: ['followUps', a], b: ['tickets', ticket.ticketKey] });
    for (let earlier = 0; earlier < index; earlier++) {
      const b = `follow-up-${earlier + 1}`;
      pairs.push({ name: `${a}:${b}`, a: ['followUps', a], b: ['followUps', b] });
    }
  });
  const answers = askSameWork(state, pairs);
  const found = new Map();
  candidates.forEach((_, index) => {
    for (const ticket of open) {
      const yes = answers[`follow-up-${index + 1}:${ticket.ticketKey}`]?.noul ?? 0;
      if (yes >= SAME_WORK && yes > (found.get(index)?.open?.confidence ?? 0)) {
        found.set(index, {
          ...found.get(index),
          open: { ticketKey: ticket.ticketKey, url: ticket.url, confidence: yes },
        });
      }
    }
    for (let earlier = 0; earlier < index; earlier++) {
      const yes = answers[`follow-up-${index + 1}:follow-up-${earlier + 1}`]?.noul ?? 0;
      if (yes >= SAME_WORK) {
        const match = found.get(index) ?? {};
        match.batch ??= [];
        match.batch.push({ index: earlier, confidence: yes });
        found.set(index, match);
      }
    }
  });
  return found;
}

// High severity first, the rest in the order given; past MAX_FILED, a finding is noted.
const ordered = findings
  .map((each, position) => ({ each, position }))
  .sort((a, b) => SEVERITY[a.each.severity] - SEVERITY[b.each.severity] || a.position - b.position)
  .map(({ each }) => each);
const noted = [];

let same = new Map();
let unchecked = null;
try {
  same = duplicatesOf(ordered);
} catch (error) {
  unchecked = error.message.split('\n')[0];
  process.stderr.write(`filing unchecked, the duplicate check failed: ${unchecked}\n`);
}

const filed = [];
const skipped = [];
const resolved = [];
const failed = [];
let slots = 0;
ordered.forEach((finding, index) => {
  const { title, description, trigger, fix, file, line, classId } = finding;
  const body = [
    description,
    `Reached by: ${trigger}`,
    `Fix: ${fix}`,
    `\`${file}:${line}\``,
    `From the security check (class ${classId}), run ${process.env.RUN_ID}.`,
  ].join('\n\n');
  const matches = same.get(index);
  const batch = matches?.batch?.filter((each) => resolved[each.index]).sort((a, b) => b.confidence - a.confidence)[0];
  const twin = matches?.open ?? (batch && { ...resolved[batch.index], confidence: batch.confidence });
  if (twin !== undefined) {
    skipped.push({ title, duplicateOf: twin.ticketKey, confidence: twin.confidence });
    resolved[index] = twin;
    process.stderr.write(`duplicate of ${twin.ticketKey} (${twin.confidence.toFixed(2)}), not filed: ${title}\n`);
    return;
  }
  if (slots >= MAX_FILED) {
    noted.push({ title });
    return;
  }
  slots++;
  const labels = ['bug', 'groom'].flatMap((label) => ['--label', label]);
  const { answer, error } = port(['ticket-source', 'create', '--title', title, ...labels], body);
  if (answer) {
    filed.push({ title, ticketKey: answer.ticketKey, url: answer.url });
    resolved[index] = { ticketKey: answer.ticketKey, url: answer.url };
  } else failed.push({ title, error });
  process.stderr.write(answer ? `filed ${answer.ticketKey}: ${title}\n` : `failed: ${title}: ${error}\n`);
});

console.log(JSON.stringify({ filed, skipped, noted, failed, unchecked }));
