// The timeline, drawn from a card's timeline in the run model: its header with the way back and the steps either side,
// thinking and messages as escaped text, a tool call's row with its input, duration and how it ended, and opened, its
// whole input, denial and result; step and try separators, a script's command and exit, and the end or the work going on.
// The filter chips count each kind of entry and hide the kinds the page hides, keeping separators.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { foldRun, type StageCard } from '../../../src/dashboard/page/run-model';
import { filterOf, inputSummary, OUTPUT_LINES, renderTimeline } from '../../../src/dashboard/page/timeline-view';
import { initialUi, type UiState } from '../../../src/dashboard/page/ui-state';
import { readEvents } from '../../../src/events/consumers/ndjson';
import { DASHBOARD_FIXTURES, GOLDEN_RUN } from '../../helpers/dashboard';

const NOW = Date.parse('2026-09-25T09:00:31.000Z');
const ui = (fields: Partial<UiState> = {}): UiState => ({ ...initialUi(0), timeline: true, ...fields });
const at = { ts: '2026-09-25T09:00:30.000Z', runId: 'x', key: 'spec#1' };

/** spec#1 of the golden run, its first 14 events, then `events`: running until one ends it. */
function spec(events: Record<string, unknown>[]): StageCard {
  const card = foldRun([...readEvents(GOLDEN_RUN).slice(0, 14), ...events]).cards[1];
  if (card === undefined) throw new Error('no spec#1');
  return card;
}

test('renders a queued entry naming the holder, as a separator no filter hides', () => {
  const holder = { runId: 'HOLDER-1', key: 'verify#1', pid: 4242, takenAt: '2026-09-25T09:00:00.000Z' };
  const card = spec([{ ...at, seq: 901, type: 'step:queued', exclusive: 'verify', holder }]);
  const queued = card.timeline.at(-1);
  if (queued === undefined) throw new Error('no queued entry');
  expect(filterOf(queued)).toBeUndefined();
  expect(renderTimeline(card, ui(), NOW).value).toContain(
    '<div class="tl-sep"><span>queued for exclusive verify · held by HOLDER-1</span></div>',
  );
});

test("a tool call's input is shown by its most telling field's first line, else as JSON, cut at 160 characters", () => {
  expect([
    inputSummary({ command: 'bun test\nsecond', file_path: 'a.ts' }),
    inputSummary({ file_path: 'a.ts', pattern: 'x' }),
    inputSummary({ pattern: 'TODO', path: 'src' }),
    inputSummary({ url: 'https://example.com' }),
    inputSummary({ command: '', limit: 3 }),
    inputSummary(['a', 1]),
    inputSummary(undefined),
    inputSummary({ command: 'x'.repeat(200) }),
  ]).toEqual([
    'bun test',
    'a.ts',
    'src',
    'https://example.com',
    '{"command":"","limit":3}',
    '["a",1]',
    '',
    `${'x'.repeat(160)}…`,
  ]);
});

test('a running call with no events yet says the timeline fills as it works, with follow off by default, and a settled one with none says so', () => {
  const running = renderTimeline(spec([]), ui(), NOW).value;
  expect(running).toContain('<span class="d-title">spec#1</span><span class="pill p-run">running</span>');
  expect(running).toStartWith('<div class="tl-top"><div class="d-h tl-h">');
  expect(running).toContain('follow</button></div>\n</div><div class="tl">');
  expect(running).toContain('<div class="qempty">nothing yet: the timeline fills as the call works</div>');
  expect(running).toContain('<button class="tog" data-action="toggle-follow">follow</button>');
  expect(running).toContain('<div class="streaming"><i></i>spec#1 is working…</div>');
  expect(renderTimeline(spec([]), ui({ follow: true }), NOW).value).toContain(
    '<button class="tog on" data-action="toggle-follow">follow</button>',
  );
  const settled = renderTimeline(
    spec([{ ...at, seq: 901, type: 'stage:end', stage: 'spec', call: 1, try: 1, outcome: 'done', durationMs: 1200 }]),
    ui(),
    NOW,
  ).value;
  expect(settled).toContain('<div class="qempty">this call recorded no timeline</div>');
  expect(settled).toContain(
    '<div class="logend"><span class="pill p-pass">done</span><span>1.2s · — · 0 tool calls</span></div>',
  );
  expect(settled).not.toContain('toggle-follow');
});

test('thinking and messages are escaped text; a tool row shows its input, duration and mark, and opened, its input, denial and result', () => {
  const card = spec([
    { ...at, seq: 901, type: 'agent:thinking', text: 'Maybe <script>alert(1)</script>?' },
    { ...at, seq: 902, type: 'agent:message', text: 'Reading & writing.' },
    { ...at, seq: 903, type: 'tool:start', callId: 'c1', tool: 'Bash', input: { command: 'git push' } },
    {
      ...at,
      seq: 904,
      type: 'permission:denied',
      callId: 'c1',
      tool: 'Bash',
      rule: 'commands',
      permissions: {},
      reason: 'not <allowed>',
    },
    { ...at, seq: 905, type: 'tool:end', callId: 'c1', status: 'denied', durationMs: 4, result: 'hook error' },
    { ...at, seq: 906, type: 'tool:start', callId: 'c2', tool: 'Read', input: { file_path: 'a.ts' } },
    { ...at, seq: 907, type: 'tool:end', callId: 'c2', status: 'completed', durationMs: 12 },
    { ...at, seq: 908, type: 'tool:start', callId: 'c3', tool: 'Grep', input: { pattern: 'x' } },
  ]);
  const closed = renderTimeline(card, ui(), NOW).value;
  expect(closed).toContain(
    '<div class="ev tht"><span class="ts">09:00:30</span><div class="col"><p>Maybe &lt;script&gt;alert(1)&lt;/script&gt;?</p></div></div>',
  );
  expect(closed).toContain(
    '<div class="ev msg"><span class="ts">09:00:30</span><div class="col"><p>Reading &amp; writing.</p>',
  );
  expect(closed).toContain(
    '<div class="tcall t-denied"><button class="trow" data-action="toggle-tool" data-call="c1" aria-expanded="false"><span class="tname">Bash</span><span class="tdet">git push</span><span class="tmeta">4ms<span class="mark">⊘</span></span></button></div>',
  );
  expect(closed).toContain('<span class="tdet">a.ts</span><span class="tmeta">12ms<span class="mark">✓</span>');
  expect(closed).toContain(
    '<div class="tcall t-running"><button class="trow" data-action="toggle-tool" data-call="c3" aria-expanded="false">',
  );
  expect(closed).toContain('<span class="tmeta"><span class="mark">…</span>');
  expect(closed).toContain('<span class="d-agent">28.5s · 3 tool calls · 1 denied</span>');
  expect(closed).not.toContain('class="tout"');

  const opened = renderTimeline(card, ui({ opened: ['c1', 'c2'] }), NOW).value;
  expect(opened).toContain(
    '<div class="tout"><div class="grp-t">input</div><pre class="code" data-scroll="input:c1">{\n  &quot;command&quot;: &quot;git push&quot;\n}</pre><div class="mini deny"><div class="mini-h">denied · commands</div><div class="mini-b">not &lt;allowed&gt;</div></div><div class="grp-t">result</div><pre class="code" data-scroll="result:c1">hook error</pre></div>',
  );
  expect(opened).toContain('<div class="tcall t-completed open">');
  expect(opened.match(/<div class="grp-t">result<\/div>/g)).toHaveLength(1);
  expect(opened.match(/data-scroll="[^"]*"/g)).toEqual([
    'data-scroll="input:c1"',
    'data-scroll="result:c1"',
    'data-scroll="input:c2"',
  ]);
});

test("a failed tool's result is marked bad, and a tool whose input is no JSON value opens to an empty input", () => {
  const card = spec([
    { ...at, seq: 901, type: 'tool:start', callId: 'c1', tool: 'Bash', input: { command: 'false' } },
    { ...at, seq: 902, type: 'tool:end', callId: 'c1', status: 'failed', durationMs: 2, result: 'exit 1' },
    { ...at, seq: 903, type: 'tool:start', callId: 'c2', tool: 'Odd' },
  ]);
  const markup = renderTimeline(card, ui({ opened: ['c1', 'c2'] }), NOW).value;
  expect(markup).toContain('<div class="grp-t">result</div><pre class="code bad" data-scroll="result:c1">exit 1</pre>');
  expect(markup).toContain('<span class="mark">✗</span>');
  expect(markup).toContain(
    '<span class="tname">Odd</span><span class="tdet"></span><span class="tmeta"><span class="mark">…</span></span></button><div class="tout"><div class="grp-t">input</div><pre class="code" data-scroll="input:c2"></pre></div>',
  );
});

test('steps and tries are separators, and a script shows its command, then its duration and exit code or signal, failed unless it passed', () => {
  const golden = foldRun(readEvents(GOLDEN_RUN)).cards.find((card) => card.key === 'publish#1');
  const publish = renderTimeline(golden as StageCard, ui(), NOW).value;
  expect(publish).toContain('<div class="tl-sep"><span>step 1/2 · describe</span></div>');
  expect(publish).toContain('<div class="tl-sep"><span>step 2/2 · open</span></div>');
  expect(publish).toContain(
    '<div class="tcall t-completed"><button class="trow" data-action="toggle-tool" data-call="script:0" aria-expanded="false"><span class="tname">$</span><span class="tdet">.sail/workflows/ticket-to-pr/stages/publish/open.sh</span><span class="tmeta">100ms<span class="mark">exit 0</span></span></button></div>',
  );
  const card = spec([
    { ...at, seq: 901, type: 'stage:start', stage: 'spec', call: 1, try: 2, kind: 'agent' },
    { ...at, seq: 902, type: 'script:exec', command: 'sleep 9', cwd: '.', envKeys: [] },
    { ...at, seq: 903, type: 'script:exit', code: null, signal: 'SIGTERM', durationMs: 900, stdoutBytes: 0 },
    { ...at, seq: 904, type: 'script:exec', command: 'make', cwd: '.', envKeys: [] },
    { ...at, seq: 905, type: 'script:exit', code: 2, durationMs: 50, stdoutBytes: 0 },
    { ...at, seq: 906, type: 'script:exec', command: 'tail -f log', cwd: '.', envKeys: [] },
    { ...at, seq: 907, type: 'script:exec', command: 'odd', cwd: '.', envKeys: [] },
    { ...at, seq: 908, type: 'script:exit', code: null, durationMs: 5, stdoutBytes: 0 },
  ]);
  const markup = renderTimeline(card, ui(), NOW).value;
  expect(markup).toContain('<div class="tl-sep"><span>try 2</span></div>');
  expect(markup).toContain(
    '<span class="tdet">sleep 9</span><span class="tmeta">900ms<span class="mark">SIGTERM</span>',
  );
  expect(markup).toContain(
    '<div class="tcall t-failed"><button class="trow" data-action="toggle-tool" data-call="script:1" aria-expanded="false"><span class="tname">$</span><span class="tdet">make</span><span class="tmeta">50ms<span class="mark">exit 2</span>',
  );
  expect(markup).toContain(
    '<div class="tcall t-running"><button class="trow" data-action="toggle-tool" data-call="script:2" aria-expanded="false"><span class="tname">$</span><span class="tdet">tail -f log</span><span class="tmeta"><span class="mark">…</span>',
  );
  expect(markup).toContain('<span class="tdet">odd</span><span class="tmeta">5ms<span class="mark"></span>');
});

test('each entry is of one kind: a failed or denied tool and a failed script are errors, and a separator is none', () => {
  const card = spec([
    { ...at, seq: 901, type: 'agent:thinking', text: 'hm' },
    { ...at, seq: 902, type: 'agent:message', text: 'ok' },
    { ...at, seq: 903, type: 'tool:start', callId: 'c1', tool: 'Read', input: {} },
    { ...at, seq: 904, type: 'tool:end', callId: 'c1', status: 'completed', durationMs: 1 },
    { ...at, seq: 905, type: 'tool:start', callId: 'c2', tool: 'Bash', input: {} },
    { ...at, seq: 906, type: 'tool:end', callId: 'c2', status: 'failed', durationMs: 1 },
    { ...at, seq: 907, type: 'tool:start', callId: 'c3', tool: 'Bash', input: {} },
    { ...at, seq: 908, type: 'tool:end', callId: 'c3', status: 'denied', durationMs: 1 },
    { ...at, seq: 909, type: 'tool:start', callId: 'c4', tool: 'Grep', input: {} },
    { ...at, seq: 910, type: 'script:exec', command: 'ok', cwd: '.', envKeys: [] },
    { ...at, seq: 911, type: 'script:exit', code: 0, outcome: 'passed', durationMs: 5, stdoutBytes: 0 },
    { ...at, seq: 912, type: 'script:exec', command: 'bad', cwd: '.', envKeys: [] },
    { ...at, seq: 913, type: 'script:exit', code: 1, outcome: 'failed', durationMs: 5, stdoutBytes: 0 },
    { ...at, seq: 914, type: 'script:exec', command: 'going', cwd: '.', envKeys: [] },
    { ...at, seq: 915, type: 'stage:start', stage: 'spec', call: 1, try: 2, kind: 'agent' },
  ]);
  expect(card.timeline.map(filterOf)).toEqual([
    'thinking',
    'messages',
    'tools',
    'errors',
    'errors',
    'tools',
    'scripts',
    'errors',
    'scripts',
    undefined,
  ]);
});

test('the chips count the kinds the call has, a hidden kind is off and its entries gone, separators stay, and all shows while one is hidden', () => {
  const card = spec([
    { ...at, seq: 901, type: 'agent:thinking', text: 'pondering' },
    { ...at, seq: 902, type: 'agent:thinking', text: 'more' },
    { ...at, seq: 903, type: 'agent:message', text: 'Saying' },
    { ...at, seq: 904, type: 'stage:start', stage: 'spec', call: 1, try: 2, kind: 'agent' },
    { ...at, seq: 905, type: 'tool:start', callId: 'c1', tool: 'Bash', input: { command: 'false' } },
    { ...at, seq: 906, type: 'tool:end', callId: 'c1', status: 'failed', durationMs: 1 },
  ]);
  const all = renderTimeline(card, ui(), NOW).value;
  expect(all).toContain(
    '<div class="tl-f"><button class="tog f-thinking on" data-action="toggle-filter" data-filter="thinking">thinking <span class="n">2</span></button><button class="tog f-messages on" data-action="toggle-filter" data-filter="messages">messages <span class="n">1</span></button><button class="tog f-errors on" data-action="toggle-filter" data-filter="errors">errors <span class="n">1</span></button></div>',
  );
  expect(all).not.toContain('data-action="show-all"');

  const errorsOnly = renderTimeline(card, ui({ hidden: ['thinking', 'messages', 'tools'] }), NOW).value;
  expect(errorsOnly).toContain('<button class="tog f-thinking" data-action="toggle-filter" data-filter="thinking">');
  expect(errorsOnly).toContain('<button class="tog" data-action="show-all">all</button>');
  expect(errorsOnly).not.toContain('pondering');
  expect(errorsOnly).not.toContain('Saying');
  expect(errorsOnly).toContain('<div class="tl-sep"><span>try 2</span></div>');
  expect(errorsOnly).toContain('<span class="tdet">false</span>');

  // A hidden kind the call doesn't have hides nothing, so all doesn't show.
  expect(renderTimeline(card, ui({ hidden: ['scripts'] }), NOW).value).not.toContain('show-all');
});

test('a filter that hides every entry says so, and a call with no entries has no chips', () => {
  const card = spec([{ ...at, seq: 901, type: 'agent:message', text: 'Only this' }]);
  const markup = renderTimeline(card, ui({ hidden: ['messages'] }), NOW).value;
  expect(markup).toContain('<div class="qempty">the filter hides every entry</div>');
  expect(markup).not.toContain('Only this');
  expect(renderTimeline(spec([]), ui(), NOW).value).not.toContain('class="tl-f"');
});

test('a call with entries but no failure still shows an errors 0 chip, last', () => {
  const card = spec([{ ...at, seq: 901, type: 'agent:thinking', text: 'pondering' }]);
  const markup = renderTimeline(card, ui(), NOW).value;
  expect(markup).toContain(
    '<div class="tl-f"><button class="tog f-thinking on" data-action="toggle-filter" data-filter="thinking">thinking <span class="n">1</span></button><button class="tog f-errors on" data-action="toggle-filter" data-filter="errors">errors <span class="n">0</span></button></div>',
  );
});

test('a step script ignores output keyed only by its call', () => {
  const card = foldRun(readEvents(GOLDEN_RUN)).cards.find((card) => card.key === 'publish#1') as StageCard;
  expect(
    renderTimeline(card, ui({ opened: ['script:0'] }), NOW, {
      'publish#1': { stdout: { state: 'loaded', value: 'WRONG' }, stderr: { state: 'missing' } },
    }).value,
  ).toContain(
    '<div class="tout"><div class="grp-t">stdout</div><div class="code">loading…</div><div class="grp-t">stderr</div><div class="code">loading…</div></div>',
  );
});

test("an opened script shows its step's stdout and stderr, escaped, the last lines of a long one, loading, and says when it printed nothing", () => {
  const golden = foldRun(readEvents(GOLDEN_RUN)).cards.find((card) => card.key === 'publish#1') as StageCard;
  const opened = ui({ opened: ['script:0'] });
  expect(
    renderTimeline(golden, ui(), NOW, { 'publish#1/open': { stdout: { state: 'loaded', value: 'x' } } }).value,
  ).not.toContain('tout');
  const long = Array.from({ length: OUTPUT_LINES + 5 }, (_, i) => `line ${i}`).join('\n');
  const both = renderTimeline(golden, opened, NOW, {
    'publish#1/open': {
      stdout: { state: 'loaded', value: '{"ok":"<yes>"}\n' },
      stderr: { state: 'loaded', value: `${long}\n` },
    },
  }).value;
  expect(both).toContain(
    '<div class="tcall t-completed open"><button class="trow" data-action="toggle-tool" data-call="script:0" aria-expanded="true">',
  );
  expect(both).toContain(
    '</button><div class="tout"><div class="grp-t">stdout</div><pre class="code" data-scroll="stdout:script:0">{&quot;ok&quot;:&quot;&lt;yes&gt;&quot;}</pre><div class="grp-t">stderr · last 200 lines</div><pre class="code" data-scroll="stderr:script:0">line 5\n',
  );
  expect(both).toContain(`line ${OUTPUT_LINES + 4}</pre></div></div>`);
  expect(both).not.toContain('line 4\n');
  expect(
    renderTimeline(golden, opened, NOW, {
      'publish#1/open': { stdout: { state: 'loading' }, stderr: { state: 'missing' } },
    }).value,
  ).toContain('<div class="tout"><div class="grp-t">stdout</div><div class="code">loading…</div></div>');
  expect(renderTimeline(golden, opened, NOW, undefined).value).toContain(
    '<div class="tout"><div class="grp-t">stdout</div><div class="code">loading…</div><div class="grp-t">stderr</div><div class="code">loading…</div></div>',
  );
  expect(
    renderTimeline(golden, opened, NOW, {
      'publish#1/open': { stdout: { state: 'loaded', value: '' }, stderr: { state: 'missing' } },
    }).value,
  ).toContain('<div class="tout"><div class="code">the script printed nothing</div></div>');
});

test('a tool row and a script row say whether they are open, and the previous and next buttons are named (ADW-508)', () => {
  const card = spec([
    { ...at, seq: 903, type: 'tool:start', callId: 'c1', tool: 'Bash', input: { command: 'git push' } },
    { ...at, seq: 904, type: 'tool:end', callId: 'c1', status: 'completed', durationMs: 4, result: 'ok' },
    { ...at, seq: 905, type: 'script:exec', command: 'make', cwd: '.', envKeys: [] },
    { ...at, seq: 906, type: 'script:exit', code: 0, durationMs: 50, stdoutBytes: 0 },
  ]);
  const closed = renderTimeline(card, ui(), NOW).value;
  expect(closed).toContain('data-call="c1" aria-expanded="false">');
  expect(closed).toContain('data-call="script:0" aria-expanded="false">');
  const opened = renderTimeline(card, ui({ opened: ['c1', 'script:0'] }), NOW).value;
  expect(opened).toContain('data-call="c1" aria-expanded="true">');
  expect(opened).toContain('data-call="script:0" aria-expanded="true">');
  expect(closed).toContain('data-by="-1" aria-label="previous call" title="previous call ([)">');
  expect(closed).toContain('data-by="1" aria-label="next call" title="next call (])">');
});

test('the timeline is drawn in a .tl-top holding the close-timeline button, the markup the narrow back-control rule reads', () => {
  const markup = renderTimeline(spec([]), ui(), NOW).value;
  expect(markup).toContain('<div class="tl-top">');
  expect(markup).toContain('data-action="close-timeline"');
  expect(markup.indexOf('class="tl-top"')).toBeLessThan(markup.indexOf('data-action="close-timeline"'));
});

const FIX_LINES = readFileSync(join(DASHBOARD_FIXTURES, 'turns', 'fix-1.ndjson'), 'utf8')
  .trim()
  .split('\n');
const fixKey = { ...at, key: 'fix#1' };

/** `fix#1` of the review run: a session with its first `count` usage lines, running. */
function fix(count = FIX_LINES.length): StageCard {
  const card = foldRun([
    { ...fixKey, seq: 1, type: 'stage:start', stage: 'fix', call: 1, try: 1, kind: 'agent' },
    { ...fixKey, seq: 2, type: 'harness:session_start', adapter: 'fake', sessionId: 's', model: 'm' },
    ...FIX_LINES.slice(0, count).map((line, i) => ({ ...fixKey, ...JSON.parse(line), seq: 3 + i })),
  ]).cards[0];
  if (card === undefined) throw new Error('no fix#1');
  return card;
}
const buttons = (markup: string) => markup.match(/<button class="tb[^"]*"[^>]*>/g) ?? [];

test("fix#1's timeline opens with 28 cost bars, the last turn 28, five cache-write turns and none mostly output", () => {
  const markup = renderTimeline(fix(), ui(), NOW).value;
  const bars = buttons(markup);
  expect(bars.length).toBe(28);
  expect(bars.at(-1)).toContain('aria-label="turn 28 · ');
  expect(markup).not.toContain('aria-label="turn 31');
  const cw = bars.filter((bar) => bar.includes('tb-cw')).map((bar) => bar.match(/data-turn="(\d+)"/)?.[1]);
  expect(cw).toEqual(['0', '2', '6', '7', '16']);
  expect(bars.filter((bar) => bar.includes('tb-out'))).toEqual([]);
  expect(markup).toContain('<div class="tb-total">provider total adds $0.23 · out 11.6k beyond the turns</div>');
});

test("the strip's heading, legend, first and last turn and context line sit in the pinned top above the filters", () => {
  const markup = renderTimeline(fix(), ui(), NOW).value;
  const top = markup.indexOf('class="tl-top"');
  const line = markup.indexOf('context 57.6k → 95.7k cached tokens a turn · 98% of input cached');
  expect(top).toBeGreaterThan(-1);
  expect(line).toBeGreaterThan(top);
  const total = markup.indexOf('class="tb-total"');
  expect(total).toBeGreaterThan(line);
  expect(total).toBeLessThan(markup.indexOf('<div class="tl">'));
  const head = markup.indexOf('class="tb-head"');
  const strip = markup.indexOf('class="tb-strip"');
  const foot = markup.indexOf('class="tb-foot"');
  expect(head).toBeGreaterThan(top);
  expect(strip).toBeGreaterThan(head);
  expect(foot).toBeGreaterThan(strip);
  expect(line).toBeGreaterThan(foot);
  const headText = markup.slice(head, strip);
  expect(headText).toContain('cost per turn');
  expect(headText.indexOf('cache read')).toBeGreaterThan(headText.indexOf('cost per turn'));
  expect(headText.indexOf('cache write &gt; 3k')).toBeGreaterThan(headText.indexOf('cache read'));
  expect(headText.indexOf('output-heavy')).toBeGreaterThan(headText.indexOf('cache write &gt; 3k'));
  const footText = markup.slice(foot, line);
  expect(footText).toContain('<span>turn 1</span>');
  expect(footText).toContain('last turn $0.02 · 3% of the call (4 output) · 28');
  expect(markup).not.toContain('mostly output');
  expect(markup).not.toContain('cache write over 3k');
  expect(strip).toBeGreaterThan(markup.indexOf('class="d-h tl-h"'));
});

test("a running call's strip gains a bar with each turn", () => {
  expect(buttons(renderTimeline(fix(2), ui(), NOW).value).length).toBe(2);
  expect(buttons(renderTimeline(fix(3), ui(), NOW).value).length).toBe(3);
});

test('a call with no usage draws no strip', () => {
  const card = foldRun([{ ...fixKey, seq: 1, type: 'stage:start', stage: 'tests', call: 1, try: 1, kind: 'script' }])
    .cards[0];
  if (card === undefined) throw new Error('no card');
  expect(card.turnUsage).toEqual([]);
  expect(renderTimeline(card, ui(), NOW).value).not.toContain('tb-');
});

test('a running call with no provider total draws no total line', () => {
  expect(renderTimeline(fix(3), ui(), NOW).value).not.toContain('tb-total');
});

/** Three turns, each ending in a usage update, with a message in each: m0, usage 1, m1, m2, usage 2, m3, usage 3. */
function turns(): StageCard {
  const message = (seq: number, text: string) => ({ ...fixKey, seq, type: 'agent:message', text });
  const usage = (seq: number, turn: number) => ({
    ...fixKey,
    seq,
    type: 'usage:update',
    turn,
    tokens: { input: turn, output: turn, cacheRead: turn, cacheWrite: 0 },
    costUsdSoFar: turn * 0.1,
  });
  const card = foldRun([
    { ...fixKey, seq: 1, type: 'stage:start', stage: 'fix', call: 1, try: 1, kind: 'agent' },
    message(2, 'm0'),
    usage(3, 1),
    message(4, 'm1'),
    message(5, 'm2'),
    usage(6, 2),
    message(7, 'm3'),
    usage(8, 3),
  ]).cards[0];
  if (card === undefined) throw new Error('no card');
  return card;
}
const turnAt = (markup: string) => [...markup.matchAll(/class="turn-at[^"]*"/g)];

test("the selected turn's bar is pressed and its first entry carries turn-at", () => {
  const markup = renderTimeline(turns(), ui({ turn: 1 }), NOW).value;
  expect(buttons(markup).map((bar) => bar.includes('aria-pressed="true"'))).toEqual([false, true, false]);
  expect(buttons(markup)[1]).toContain(' on"');
  expect(turnAt(markup).length).toBe(1);
  expect(markup).toContain('<div class="turn-at ev msg"><span class="ts">09:00:30</span><div class="col"><p>m1</p>');
  expect(renderTimeline(turns(), ui(), NOW).value).not.toContain('turn-at');
  // A hidden kind: the next shown entry takes it, else the closing row.
  const hidden = renderTimeline({ ...turns(), state: 'settled' }, ui({ turn: 1, hidden: ['messages'] }), NOW).value;
  expect(hidden).toContain('<div class="turn-at logend">');
  expect(turnAt(hidden).length).toBe(1);
  const running = renderTimeline({ ...turns(), state: 'running' }, ui({ turn: 2, hidden: ['messages'] }), NOW).value;
  expect(running).toContain('<div class="turn-at streaming">');
});
