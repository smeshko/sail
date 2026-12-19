// What the chore workflow counts as prose: a Markdown file outside the folders whose Markdown changes behaviour (a
// prompt or a template under `.sail/` or the workflow package) or is read by a tool. The chore's `prose-only` stage and review-light's `prose-changes` stage import it. The `write` stage's
// `!` write globs and its prompt name the same folders by hand, and test/sail/prose-only.test.ts fails when they differ
// from PROSE_EXCLUDED: change all three together.
export const PROSE_EXCLUDED = ['.sail/', 'packages/sail-workflows/', 'src/', 'test/', 'types/', 'schemas/', '.github/'];

/** Whether `path` (relative to the repository) is a `.md` file, in any case, outside every excluded folder. */
export function isProse(path) {
  const lower = path.toLowerCase();
  return lower.endsWith('.md') && !PROSE_EXCLUDED.some((folder) => lower.startsWith(folder));
}
