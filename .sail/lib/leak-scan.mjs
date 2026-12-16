// The exact leak scan of the leak-check stage, for any stage that checks lines it adds: a tracker key of any prefix but
// sail's own (ALLOWED), in any file outside test/, and each term of the denylist, one per line, matched whole-word and
// case-insensitively. The denylist lives outside git, at `$SAIL_HOME/leak-denylist.txt` (`~/.sail/leak-denylist.txt` by
// default); without it, only keys are scanned for.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Prefixes that look like tracker keys but are sail's own, or no tracker's at all. */
const ALLOWED = new Set(['ADW', 'FAKE', 'ADR', 'TASK', 'UTF', 'SHA', 'ISO', 'RFC']);
const KEY = /\b([A-Z][A-Z]{1,9})-\d+\b/g;

const literal = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The denylist file's path, and its terms with the pattern each is matched by. */
export function denylist() {
  const home = process.env.SAIL_HOME || join(homedir(), '.sail');
  const listed = join(home, 'leak-denylist.txt');
  const terms = existsSync(listed)
    ? readFileSync(listed, 'utf8')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '' && !line.startsWith('#'))
    : [];
  const denied = terms.map((term) => ({ term, pattern: new RegExp(`(?<![\\w-])${literal(term)}(?![\\w-])`, 'i') }));
  return { listed, terms, denied };
}

/** The hits of one added line, each with the `group` it counts under: `key:<prefix>` or `denylist:<term>`. */
export function scanLine(file, line, added, denied) {
  const hits = [];
  for (const [match, prefix] of file.startsWith('test/') ? [] : added.matchAll(KEY)) {
    if (!ALLOWED.has(prefix)) hits.push({ file, line, match, kind: 'key', group: `key:${prefix}` });
  }
  for (const { term, pattern } of denied)
    if (pattern.test(added)) hits.push({ file, line, match: term, kind: 'denylist', group: `denylist:${term}` });
  return hits;
}
