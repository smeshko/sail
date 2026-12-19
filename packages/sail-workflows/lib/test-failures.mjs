// Reads Bun's test output, a gate's or a CI job's, for review's validate and merge stages: the tests that failed with
// their files, the errors printed above them, the Bun version, and the files a coverage table shows under the line threshold. A CI job log has an Actions timestamp and may have
// colour on every line, which `lines` strips, so a gate's own output reads the same as before.

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');

/** `text`'s lines without a leading Actions timestamp or ANSI colour. */
function lines(text) {
  return text.split('\n').map((line) => line.replace(ANSI, '').replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, ''));
}

/** The Bun version `bun test v<version>` printed in `text`, or undefined. */
export function bunVersion(text) {
  return /bun test v(\S+)/.exec(text)?.[1];
}

/**
 * Each test that failed in the gate's log, once, with the file whose header Bun printed last above it: Bun prints a
 * file's name before each run of its results, and every failure again, without it, in its closing summary. A failure
 * before any header is left out, unless `unfiled`, which keeps it with no file.
 */
export function failingTests(text, { unfiled = false } = {}) {
  const found = new Map();
  let file;
  for (const line of lines(text)) {
    const header = /^(test\/\S+\.test\.ts):$/.exec(line);
    if (header) file = header[1];
    if (!line.startsWith('(fail) ') || (file === undefined && !unfiled)) continue;
    const test = line.slice('(fail) '.length).replace(/ \[[\d.]+m?s\]$/, '');
    if (!found.has(test)) found.set(test, { test, file });
  }
  return [...found.values()];
}

/**
 * Each failing test with the error lines Bun printed above it, then the counts: what the implementer needs, which the
 * plain tail leaves out. Undefined when no test failed, as when typecheck or lint stopped the gate.
 */
export function failures(text) {
  const all = lines(text);
  const blocks = new Map();
  let from = 0;
  all.forEach((line, at) => {
    if (/^\((pass|skip)\)/.test(line)) from = at + 1;
    if (!line.startsWith('(fail)')) return;
    // Bun prints each failure again in its closing summary, without the error above it.
    const name = line.replace(/ \[[\d.]+m?s\]$/, '');
    if (!blocks.has(name)) blocks.set(name, all.slice(Math.max(from, at - 20), at).join('\n'));
    from = at + 1;
  });
  if (blocks.size === 0) return undefined;
  let errors = '';
  for (const [name, block] of blocks) {
    if (errors.length + block.length > 5000) break;
    errors += `${block}\n${name}\n\n`;
  }
  const counts = all.filter((line) => /^ \d+ (pass|skip|fail)$|^Ran \d+ tests/.test(line)).join('\n');
  return [
    `${blocks.size} failing test${blocks.size === 1 ? '' : 's'}:`,
    [...blocks.keys()].join('\n'),
    'The first ones, with their errors:',
    errors.trimEnd(),
    counts,
  ].join('\n\n');
}

/** A regular expression for `bun test -t` that matches exactly these tests' names, a ` > ` between describes included. */
export function namePattern(names) {
  const safe = (segment) => segment.replace(/[^A-Za-z0-9 _]/g, '.');
  return `^(?:${names.map((name) => name.split(' > ').map(safe).join('.+')).join('|')})$`;
}

/** The tests Bun reports it ran in `text`: the last ` N pass` plus the last ` N fail`, or undefined when it printed neither. */
export function ranCount(text) {
  const last = (word) => {
    const found = lines(text).filter((line) => new RegExp(`^ \\d+ ${word}$`).test(line));
    return found.length === 0 ? undefined : Number(found[found.length - 1].trim().split(' ')[0]);
  };
  const [pass, fail] = [last('pass'), last('fail')];
  return pass === undefined && fail === undefined ? undefined : (pass ?? 0) + (fail ?? 0);
}

/** The line-coverage threshold `bunfig.toml`'s text sets, as a fraction (`0.8`), or undefined when it sets none. */
export function lineThreshold(bunfigText) {
  try {
    const threshold = Bun.TOML.parse(bunfigText).test?.coverageThreshold;
    const lines = typeof threshold === 'object' && threshold !== null ? threshold.lines : threshold;
    return typeof lines === 'number' ? lines : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The files of `text`'s coverage tables whose line coverage is under `threshold`, lowest first: Bun marks none, so the
 * rows are compared, in hundredths as integers. A file in two tables is listed once, with its last row.
 */
export function underThreshold(text, threshold) {
  const found = new Map();
  let inTable = false;
  for (const line of lines(text)) {
    if (/^File\s*\|\s*% Funcs\s*\|\s*% Lines\s*\|/.test(line)) {
      inTable = true;
      continue;
    }
    if (!inTable || /^-+\|/.test(line)) continue;
    const row = /^\s*(.+?)\s*\|\s*([\d.]+)\s*\|\s*([\d.]+)\s*\|\s*(.*?)\s*$/.exec(line);
    if (!row) {
      inTable = false;
      continue;
    }
    if (row[1] === 'All files') continue;
    const percent = Number(row[3]);
    if (Math.round(percent * 100) < Math.round(threshold * 10000)) {
      found.set(row[1], { file: row[1], lines: percent, uncovered: row[4] });
    } else found.delete(row[1]);
  }
  return [...found.values()].sort((a, b) => a.lines - b.lines || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** The summary's section naming the files under `threshold`, at most 20, or undefined when none is. */
export function coverageGaps(text, threshold) {
  const under = underThreshold(text, threshold);
  if (under.length === 0) return undefined;
  const percent = Number((threshold * 100).toFixed(2));
  const rows = under
    .slice(0, 20)
    .map(
      ({ file, lines: covered, uncovered }) =>
        `${file}: ${covered.toFixed(2)}% of lines${uncovered ? `, uncovered ${uncovered}` : ''}`,
    );
  if (under.length > 20) rows.push(`and ${under.length - 20} more`);
  return [
    `Files under the ${percent}% line threshold (bunfig.toml), which fails \`verify\` though every test passes:`,
    ...rows,
  ].join('\n');
}
