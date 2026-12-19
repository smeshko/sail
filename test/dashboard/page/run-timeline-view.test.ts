// The run timeline drawn (ADW-674), over PR 404's recorded run.
import { expect, test } from 'bun:test';
import { emptyRun, foldRun } from '../../../src/dashboard/page/run-model';
import { renderRunTimeline } from '../../../src/dashboard/page/run-timeline-view';
import { initialUi } from '../../../src/dashboard/page/ui-state';
import { readEvents } from '../../../src/events/consumers/ndjson';
import { PR_404_RUN as PR_404 } from '../../helpers/dashboard';

test("PR 404's timeline draws its group heading, one lane per call with its select-card label, agent and script bars in their own classes, each bar's duration and cost, and the critical-path line", () => {
  const out = String(renderRunTimeline(foldRun(readEvents(PR_404)), initialUi(0), 0));
  expect(out).toContain('run.all · 8 in parallel · 5m 31s');
  expect(out).toContain('fix loop · iteration 1 of 3');
  expect(out.match(/class="tl-lane/g)?.length).toBe(23);
  expect(out).toContain('data-action="select-card" data-key="fix#1"');
  expect(out).toContain('tl-bar tl-agent');
  expect(out).toContain('tl-bar tl-script');
  const fix = out.slice(out.indexOf('data-key="fix#1"'));
  expect(fix.slice(0, fix.indexOf('</div>', fix.indexOf('tl-facts')))).toContain('<b>16m 54s</b> <span>$1.04</span>');
  expect(out).toContain('critical path · fix#1 16m 54s 54%');
});

test('a run with no start time says no start time yet', () => {
  expect(String(renderRunTimeline(emptyRun(), initialUi(0), 0))).toContain('no start time yet');
});
