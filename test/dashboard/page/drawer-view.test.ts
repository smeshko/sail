// The file drawer: nothing while no file is open, then the file's name and path with a way to close, and its body: the
// server's markdown HTML as it came, any other file escaped, or loading, or why it isn't there.
import { expect, test } from 'bun:test';
import { isMarkdown, renderDrawer } from '../../../src/dashboard/page/drawer-view';
import { initialUi, type UiState } from '../../../src/dashboard/page/ui-state';

const ui = (file?: UiState['file']): UiState => ({ ...initialUi(0), ...(file === undefined ? {} : { file }) });
const plan = { name: 'plan.md', path: '02-plan/call-1/plan.md' };

test('a markdown path is .md or .markdown, in any case', () => {
  expect(['a.md', 'b.MARKDOWN', 'c.txt', 'md', 'd.md.json'].map(isMarkdown)).toEqual([true, true, false, false, false]);
});

test('closed, the drawer is empty; open, it has the name, the path and a close button, and says loading', () => {
  expect(renderDrawer(ui(), { state: 'loaded', value: 'x' }).value).toBe('');
  expect(renderDrawer(ui(plan), { state: 'loading' }).value).toBe(
    '<div class="drawer-h"><span><b>plan.md</b><span class="d">02-plan/call-1/plan.md</span></span><button class="btn" data-action="close-file" aria-label="close" title="close (Esc)">✕</button></div><div class="drawer-b"><div class="code">loading…</div></div>',
  );
  expect(renderDrawer(ui(plan), undefined).value).toContain('loading…');
});

test("markdown is the server's HTML as it came, any other file is escaped text, and a missing one says so", () => {
  expect(renderDrawer(ui(plan), { state: 'loaded', value: '<h1>Plan</h1>' }).value).toContain(
    '<div class="drawer-b"><div class="md"><h1>Plan</h1></div></div>',
  );
  const json = { name: 'ticket.json', path: '00-intake/call-1/out/ticket.json' };
  expect(renderDrawer(ui(json), { state: 'loaded', value: '{"a":"<b>"}' }).value).toContain(
    '<pre class="code">{&quot;a&quot;:&quot;&lt;b&gt;&quot;}</pre>',
  );
  expect(renderDrawer(ui(json), { state: 'missing' }).value).toContain(
    '<div class="code bad">this file is not in the run</div>',
  );
});

test("the drawer's close button is named (ADW-508)", () => {
  expect(renderDrawer(ui(plan), undefined).value).toContain(
    'data-action="close-file" aria-label="close" title="close (Esc)">✕</button>',
  );
});

test('with a file to diff against, the drawer draws each line prefixed + - or a space, naming both paths (ADW-676)', () => {
  const diffing = ui({ name: 'prompt.md', path: '01-fix/call-1/prompt.md', against: 'definition/fix/prompt.md' });
  const markup = renderDrawer(
    diffing,
    { state: 'loaded', value: '## Conventions\nkeep\nnew' },
    { state: 'loaded', value: 'keep\nold' },
  ).value;
  expect(markup).toContain('<span class="d">01-fix/call-1/prompt.md against definition/fix/prompt.md</span>');
  expect(markup).toContain(
    '<pre class="code diff"><span class="add">+## Conventions\n</span><span class="ctx"> keep\n</span><span class="del">-old\n</span><span class="add">+new\n</span></pre>',
  );
  // It is a diff of the files' text even for markdown: the file is never drawn as HTML.
  expect(markup).not.toContain('class="md"');
});

test('a diff waits for both files, says one is missing, and says a pair too large to diff is', () => {
  const diffing = ui({ name: 'prompt.md', path: 'a.md', against: 'b.md' });
  const loaded = { state: 'loaded' as const, value: 'x' };
  expect(renderDrawer(diffing, loaded, { state: 'loading' }).value).toContain('loading…');
  expect(renderDrawer(diffing, loaded, undefined).value).toContain('loading…');
  expect(renderDrawer(diffing, loaded, { state: 'missing' }).value).toContain(
    '<div class="code bad">this file is not in the run</div>',
  );
  const lines = (prefix: string) => ({
    state: 'loaded' as const,
    value: Array.from({ length: 2500 }, (_, i) => `${prefix}${i}`).join('\n'),
  });
  expect(renderDrawer(diffing, lines('a'), lines('b')).value).toContain('<div class="code">too large to diff</div>');
});

test('prompt.md with no file to diff against draws as markdown, as any markdown file does', () => {
  const plain = ui({ name: 'prompt.md', path: '01-fix/call-1/prompt.md' });
  expect(renderDrawer(plain, { state: 'loaded', value: '<h1>Task</h1>' }).value).toContain(
    '<div class="md"><h1>Task</h1></div>',
  );
});
