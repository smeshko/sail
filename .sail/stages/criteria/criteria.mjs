// The criteria files' format and the pick, pure: no file is read here. A criteria file is `.sail/expertise/<area>.md`, YAML
// frontmatter holding the file's `paths` (globs) and its `criteria` (`id`, `rule`, `evidence`, optional `always`).

const KEBAB = /^[a-z0-9]+(-[a-z0-9]+)*$/;

// A copy of `globToRegExp` and `matchesGlob` in sail's `src/sdk/globs.ts`, which memory entries match paths with. A script
// stage can't import it: the script runs from the run's copy of `.sail/`, where `sail` resolves to no module: only a stage's
// or workflow's TypeScript is loaded through sail. `test/sail/criteria.test.ts` compares the two on a table of
// globs and paths, so a change to sail's matcher fails there until this copy follows it.

/** A glob as a regular expression over a `/`-separated path, with the semantics of `matchesGlob` in `sail`. */
function globToRegExp(glob) {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else out += '[^/]*';
    } else if (c === '?') out += '[^/]';
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/** Whether some glob not starting with `!` matches the path and no `!` glob (read without it) does. */
export function matches(path, globs) {
  const hit = (glob) => globToRegExp(glob).test(path);
  return globs.some((g) => !g.startsWith('!') && hit(g)) && !globs.some((g) => g.startsWith('!') && hit(g.slice(1)));
}

const text = (value) => typeof value === 'string' && value.trim() !== '';

/** Parses a criteria file, or throws a message naming `file` and the problem. */
export function parseCriteriaFile(source, file) {
  const found = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
  if (found === null) throw new Error(`${file}: no frontmatter between --- lines`);
  let front;
  try {
    front = Bun.YAML.parse(found[1]);
  } catch (error) {
    throw new Error(`${file}: the frontmatter is not YAML: ${error instanceof Error ? error.message : error}`);
  }
  if (front === null || typeof front !== 'object' || Array.isArray(front))
    throw new Error(`${file}: the frontmatter is not a mapping`);
  const { paths = [], criteria } = front;
  if (!Array.isArray(paths) || !paths.every(text)) throw new Error(`${file}: paths is not a list of globs`);
  if (!Array.isArray(criteria) || criteria.length === 0) throw new Error(`${file}: criteria is not a list of criteria`);
  const parsed = criteria.map((each, index) => {
    if (each === null || typeof each !== 'object') throw new Error(`${file}: criterion ${index + 1} is not a mapping`);
    const { id, rule, evidence, always = false } = each;
    if (!text(id) || !KEBAB.test(id)) throw new Error(`${file}: criterion ${index + 1} has no kebab-case id (${id})`);
    if (!text(rule)) throw new Error(`${file}: criterion ${id} has no rule`);
    if (!text(evidence)) throw new Error(`${file}: criterion ${id} has no evidence`);
    if (typeof always !== 'boolean')
      throw new Error(`${file}: criterion ${id} has an always that is not true or false`);
    if (!always && paths.length === 0)
      throw new Error(`${file}: criterion ${id} is not always and the file has no paths`);
    return { id, rule: rule.trim(), evidence: evidence.trim(), always };
  });
  return { file, paths, criteria: parsed };
}

/**
 * The criteria that apply: each `always` one, and each one in a file whose `paths` match some changed path, in file then
 * list order. `matches(path, globs)` is the path matcher. An id held twice throws, naming both files.
 */
export function pickCriteria(files, changed, match) {
  const seen = new Map();
  for (const { file, criteria } of files)
    for (const { id } of criteria) {
      if (seen.has(id)) throw new Error(`criterion ${id} is in both ${seen.get(id)} and ${file}`);
      seen.set(id, file);
    }
  const picked = [];
  const named = [];
  for (const { file, paths, criteria } of files) {
    const touched = changed.some((path) => match(path, paths));
    const kept = criteria.filter((each) => each.always || touched);
    if (kept.length === 0) continue;
    named.push(file);
    for (const each of kept) picked.push({ ...each, file });
  }
  return { files: named, criteria: picked };
}
