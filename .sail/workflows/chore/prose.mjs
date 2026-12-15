// What the chore workflow counts as prose: a Markdown file outside the folders whose Markdown changes behaviour (a
// prompt or a template under `.sail/`) or is read by a tool. The `write` stage's permissions and the `prose-only` stage
// both use it, so the rule has one home.
export const PROSE_EXCLUDED = ['.sail/', 'src/', 'test/', 'types/', 'schemas/', '.github/'];

/** Whether `path` (relative to the repository) is a `.md` file, in any case, outside every excluded folder. */
export function isProse(path) {
  const lower = path.toLowerCase();
  return lower.endsWith('.md') && !PROSE_EXCLUDED.some((folder) => lower.startsWith(folder));
}
