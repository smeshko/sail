// The top bar's figure is the sum of what `sail cost --since today` reports over the registered repositories (ADW-682).
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { index } from '../../src/dashboard/files';
import { listRepos, todaySpend } from '../../src/dashboard/page/index-model';
import { costReport, parseSince } from '../../src/engine/cost';
import { type Machine, machine } from '../helpers/dashboard';
import { copyGoldenRun } from '../helpers/golden-run';

let m: Machine;
beforeEach(() => {
  m = machine();
});
afterEach(() => m.remove());

test('todaySpend over the index equals the cost reports of today, summed over the registered repositories', () => {
  const now = new Date();
  now.setHours(12, 0, 0, 0);
  const today = (hour: number) => new Date(new Date(now).setHours(hour)).toISOString();
  const yesterday = new Date(new Date(now).setDate(now.getDate() - 1)).toISOString();
  // The golden run each clone holds started long ago; each clone gets runs today and yesterday as well.
  copyGoldenRun(m.alpha.clone, { runId: 'FAKE-10-01M3A7H2KQ9V4T6V2XRJ5KWD3A', startedAt: today(1) });
  copyGoldenRun(m.alpha.clone, { runId: 'FAKE-11-01M3A7H2KQ9V4T6V2XRJ5KWD3B', startedAt: yesterday });
  copyGoldenRun(m.beta.clone, { runId: 'FAKE-12-01M3A7H2KQ9V4T6V2XRJ5KWD3C', startedAt: today(2) });
  copyGoldenRun(m.beta.clone, { runId: 'FAKE-13-01M3A7H2KQ9V4T6V2XRJ5KWD3D', startedAt: today(3) });

  const since = parseSince('today', now);
  if (!(since instanceof Date)) throw new Error('today was refused');
  const reports = [m.alpha, m.beta].map((clone) => costReport(clone.sailDir, { since }));
  const tz = -now.getTimezoneOffset();
  const spend = todaySpend(listRepos(index(m.registryDir), now.getTime()), { now: now.getTime(), tz });

  expect(reports.map((report) => report.runs)).toEqual([1, 2]);
  expect(spend.runs).toBe(3);
  expect(spend.usd).toBeCloseTo(
    reports.reduce((sum, report) => sum + report.totalUsd, 0),
    9,
  );
  expect(spend.usd).toBeCloseTo(4.05, 9);
});
