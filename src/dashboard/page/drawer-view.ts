// The file drawer: one of a call's files, opened from the inspector's files tab, over the right of the page. A markdown
// file comes from the server as HTML it built with every piece of the file escaped (src/dashboard/markdown.ts), and
// any other file as text, escaped here. With `ui.file.against`, the file is drawn as a line diff against a second run
// file: the rendered `prompt.md` against the stage's source prompt. Closed, the drawer is empty, and the page hides it.
import { html, raw, type SafeHtml } from './html';
import type { Loaded } from './inspector-view';
import { lineDiff } from './line-diff';
import type { UiState } from './ui-state';

/** Whether the file at `path` is shown as markdown. */
export const isMarkdown = (path: string) => /\.(md|markdown)$/i.test(path);

const MARKS = { add: '+', del: '-', ctx: ' ' } as const;

/** The lines of `after` against `before`, each prefixed `+`, `-` or a space, or why there is no diff. */
function diffBody(before: string, after: string): SafeHtml {
  const lines = lineDiff(before, after);
  if (lines === undefined) return html`<div class="code">too large to diff</div>`;
  return html`<pre class="code diff">${lines.map(
    ({ op, line }) => html`<span class="${op}">${MARKS[op]}${line}\n</span>`,
  )}</pre>`;
}

/**
 * The drawer for the file `ui.file`, from `loaded`, or nothing when no file is open. `against` is the file it is
 * diffed against, read the same way.
 */
export function renderDrawer(ui: UiState, loaded: Loaded<string> | undefined, against?: Loaded<string>): SafeHtml {
  const file = ui.file;
  if (file === undefined) return html``;
  const reads = file.against === undefined ? [loaded] : [loaded, against];
  const missing = reads.find((read) => read?.state === 'missing');
  const body = reads.some((read) => read === undefined || read.state === 'loading')
    ? html`<div class="code">loading…</div>`
    : missing?.state === 'missing'
      ? html`<div class="code bad">${missing.message ?? 'this file is not in the run'}</div>`
      : loaded?.state !== 'loaded'
        ? ''
        : file.against !== undefined && against?.state === 'loaded'
          ? diffBody(against.value, loaded.value)
          : isMarkdown(file.path)
            ? html`<div class="md">${raw(loaded.value)}</div>`
            : html`<pre class="code">${loaded.value}</pre>`;
  const paths =
    file.against === undefined
      ? html`<span class="d">${file.path}</span>`
      : html`<span class="d">${file.path} against ${file.against}</span>`;
  return html`<div class="drawer-h"><span><b>${file.name}</b>${paths}</span><button class="btn" data-action="close-file" aria-label="close" title="close (Esc)">✕</button></div><div class="drawer-b">${body}</div>`;
}
