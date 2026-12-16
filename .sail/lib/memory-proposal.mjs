// What the propose-memory stage does with an entry a memory prompt proposed: put it in a memory file's text, list its
// strings as lines for the leak scan, and ask Jev whether it says what another entry already says. Pure, but for the
// denylist the leak scan reads, so the stage and its test share it.
import { noul, SAIL_NOTE } from './jev-check.mjs';
import { denylist, scanLine } from './leak-scan.mjs';

/** The probability of yes at or over which an entry is dropped as the same as another one on the branch. */
export const SAME_ENTRY = 0.8;

const quote = (value) => JSON.stringify(value);
const list = (items) => `[${items.map(quote).join(', ')}]`;

/** An entry as the block of a memory file's `entries` list, its strings double-quoted, its id too. */
export function entryBlock(entry) {
  const when = [];
  if (entry.when.paths?.length) when.push(`      paths: ${list(entry.when.paths)}`);
  if (entry.when.keywords?.length) when.push(`      keywords: ${list(entry.when.keywords)}`);
  return [
    `  - id: ${quote(entry.id)}`,
    `    memory: ${quote(entry.memory)}`,
    `    source: ${quote(entry.source)}`,
    '    when:',
    ...when,
    '',
  ].join('\n');
}

/** The id of the entry a block of the list holds. */
function idOf(block) {
  const parsed = Bun.YAML.parse(`entries:\n${block}`);
  return parsed?.entries?.[0]?.id;
}

/** The memory file's text split into what leads the `entries:` line, and the blocks of its list. */
function parts(text) {
  const lines = text.split('\n');
  const at = lines.findIndex((line) => /^entries:/.test(line));
  if (at === -1) throw new Error('the memory file has no entries: key');
  const head = lines.slice(0, at);
  const rest = lines.slice(at + 1);
  const blocks = [];
  for (const line of rest) {
    if (/^ {2}- /.test(line)) blocks.push([line]);
    else if (blocks.length > 0) blocks.at(-1).push(line);
  }
  return { head, blocks: blocks.map((block) => `${block.join('\n').replace(/\n+$/, '')}\n`) };
}

/**
 * The memory file's text with `entry` added, or in place of the entry with the same `id`, the others as they were and in
 * order. The file's leading comment lines are kept.
 */
export function applyEntry(text, entry) {
  const { head, blocks: found } = parts(text);
  // A list in another layout (unindented, indented otherwise, or in flow style) yields blocks that are not its entries:
  // it is written again from the parsed entries, two-space blocks, so none of them is lost.
  const parsed = entriesOf(text);
  const blocks =
    found.length === parsed.length && found.every((block, i) => idOf(block) === parsed[i]?.id)
      ? found
      : parsed.map(entryBlock);
  const added = entryBlock(entry);
  const at = blocks.findIndex((block) => idOf(block) === entry.id);
  if (at === -1) blocks.push(added);
  else blocks[at] = added;
  return `${[...head, 'entries:'].join('\n')}\n${blocks.join('')}`;
}

/** The entries of the memory file's text, as the blocks hold them. */
export function entriesOf(text) {
  return Bun.YAML.parse(text)?.entries ?? [];
}

/** The strings of an entry as the lines `leakHits` scans, numbered from 1, with `file` as their file. */
export function entryLines(entry, file) {
  const texts = [entry.id, entry.memory, entry.source, ...(entry.when.paths ?? []), ...(entry.when.keywords ?? [])];
  return texts.map((text, i) => ({ file, line: i + 1, text }));
}

/** The exact scan's hits among `lines`: a tracker key that is not sail's, and a term of the denylist. */
export function leakHits(lines, denied = denylist().denied) {
  return lines.flatMap(({ file, line, text }) => scanLine(file, line, text, denied));
}

/**
 * The request that asks Jev whether `entry` says the same as each of `others`: `{ state, questions, ids }`, one noul
 * question `same-<n>` per other entry, the entry's own text and the others' in the state.
 */
export function sameQuestions(entry, others) {
  const ids = others.map((_, i) => `same-${i + 1}`);
  const state = {
    note: SAIL_NOTE,
    entry: { memory: entry.memory, when: entry.when },
    others: Object.fromEntries(others.map((other, i) => [ids[i], { memory: other.memory, when: other.when }])),
  };
  const questions = Object.fromEntries(
    ids.map((id) => [
      id,
      noul(
        `Does entry.memory give the same guidance as others.${id}.memory, so that keeping both adds nothing?`,
        'The same guidance, however it is worded.',
        'Different guidance, or the same topic with another rule.',
      ),
    ]),
  );
  return { state, questions, ids };
}
