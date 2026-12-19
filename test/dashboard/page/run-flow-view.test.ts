// The run flow lens drawn (ADW-675), over the recorded PR 404 run: chips that open files, chips that don't, phase
// headings, the stop node and the empty run.
import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { renderRunFlow } from '../../../src/dashboard/page/run-flow-view';
import { emptyRun, foldRun } from '../../../src/dashboard/page/run-model';
import { initialUi } from '../../../src/dashboard/page/ui-state';
import { readEvents } from '../../../src/events/consumers/ndjson';
import { GOLDEN_RUN, PR_404_RUN } from '../../helpers/dashboard';

const markup = () => renderRunFlow(foldRun(readEvents(PR_404_RUN)), initialUi(0)).value;
/** The markup of the node with `key`, from its button to the start of the next node. */
const nodeOf = (html: string, key: string) => {
  const at = html.indexOf(`data-key="${key}"`);
  const from = html.lastIndexOf('<button', at);
  const next = html.indexOf('<div class="fl-n">', at);
  return html.slice(from, next === -1 ? undefined : next);
};

test('a produced chip is a button that opens its run file, with its readers in the title', () => {
  const html = markup();
  expect(html).toContain(
    '<button class="fl-chip" type="button" data-action="open-file" data-name="requirements.md" data-path="01-requirements/call-1/out/requirements.md" title="read by',
  );
  expect(html).toContain('→ requirements.md');
});

test('demonstrate#1 and fix#1 show ← requirements.md · requirements#1', () => {
  const html = markup();
  for (const key of ['demonstrate#1', 'fix#1']) {
    expect(nodeOf(html, key)).toContain('← requirements.md <span class="d">· requirements#1</span>');
  }
});

test('a workflow value is a span chip with no open-file', () => {
  const html = markup();
  expect(html).toContain('<span class="fl-chip" title="">← findings <span class="d">· workflow</span></span>');
});

test('the group and the loop are headed, and the stop node is red with its reason', () => {
  const html = markup();
  expect(html).toContain('<div class="grp-t">run.all · 8 in parallel</div>');
  expect(html).toContain('fix loop · iteration 1 of 3');
  const stop = nodeOf(html, 'hand-over#1');
  expect(stop).toContain('fl-err');
  expect(stop).toContain('<div class="fl-stop">workflow_failed</div>');
});

test('a node carries the cursor and selection classes of the ui', () => {
  const model = foldRun(readEvents(PR_404_RUN));
  const html = renderRunFlow(model, { ...initialUi(0), cursor: 1, key: 'intake#1' }).value;
  expect(html).toMatch(/class="fl-node sel"[^>]*data-key="intake#1"/);
  expect(html).toContain(`class="fl-node cursor`);
});

test('a run with no calls says so', () => {
  expect(renderRunFlow(emptyRun(), initialUi(0)).value).toBe('<div class="fl-none">no calls yet</div>');
});

test('a node with outputs draws its commits chip as a button opening result.json', () => {
  const model = foldRun(readEvents(GOLDEN_RUN));
  const output = JSON.parse(readFileSync(join(GOLDEN_RUN, '02-implement/call-1/result.json'), 'utf8')).output;
  const outputs = {
    'implement#1': { state: 'loaded' as const, value: output },
    'implement#2': { state: 'loading' as const },
  };
  const html = renderRunFlow(model, initialUi(0), outputs).value;
  expect(nodeOf(html, 'implement#1')).toContain(
    '<button class="fl-chip" type="button" data-action="open-file" data-name="result.json" data-path="02-implement/call-1/result.json" title="read by no call">→ commits 8954145 17c569c</button>',
  );
  expect(nodeOf(html, 'implement#2')).not.toContain('→ commits');
  expect(renderRunFlow(model, initialUi(0)).value).not.toContain('→ commits');
});
