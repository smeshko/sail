// `sail cost`: what the runs in `.sail-runs/` spent, in all, per merged pull request, and by workflow, stage and model.
// It reads only `.sail-runs/`, never `project.yaml`, as `sail runs` does, and is offline: a merge counts only when a
// run's events hold its `codehost:merged`.
import { costReport, DEFAULT_TOP, parseSince } from '../../engine/cost';
import { RUNS_DIR } from '../../engine/run-dir';
import { findSailDir } from '../../engine/sail-dir';
import { EXIT_OK, type ExitCode } from '../exit-codes';
import { count, formatUsd, table } from '../format';
import type { Io, Parsed } from '../index';
import { refuseAs } from './run-workflow';

const COMMAND = 'sail cost';

const percent = (share: number) => `${Math.round(share * 100)}%`;
const day = (iso: string | undefined) => (iso === undefined ? '?' : iso.slice(0, 10));

export function cost(args: Parsed, io: Io): ExitCode {
  const refuse = refuseAs(io, COMMAND);
  const found = findSailDir(io.cwd);
  if ('refused' in found) return refuse(found.refused);
  const sinceText = args.values.since;
  const topText = args.values.top;
  const workflow = args.values.workflow;
  let since: Date | undefined;
  if (typeof sinceText === 'string') {
    const parsed = parseSince(sinceText, io.now?.() ?? new Date());
    if ('refused' in parsed) return refuse(parsed.refused);
    since = parsed;
  }
  let top = DEFAULT_TOP;
  if (typeof topText === 'string') {
    if (!/^[1-9][0-9]*$/.test(topText)) return refuse(`--top '${topText}' is not a positive whole number`);
    top = Number(topText);
  }
  const report = costReport(found.dir, {
    top,
    ...(since === undefined ? {} : { since }),
    ...(typeof workflow === 'string' ? { workflow } : {}),
  });
  const skipped = `${count(report.skipped, 'run')} whose events can't be read`;
  if (report.runs === 0) {
    const where = `${typeof workflow === 'string' ? ` for workflow ${workflow}` : ''}${since === undefined ? '' : ` since ${since.toISOString()}`}`;
    io.stdout(`no runs in ${RUNS_DIR}/${where}\n`);
    if (report.skipped > 0) io.stdout(`skipped  ${skipped}\n`);
    return EXIT_OK;
  }
  const facts = [
    ['runs', `${count(report.runs, 'run')}, ${day(report.from)} to ${day(report.to)}`],
    ['total', formatUsd(report.totalUsd)],
    [
      'merged',
      `${count(report.merged.length, 'pull request')} (merged by sail; a merge made on the code host is not counted)`,
    ],
    ['per merged pull request', report.perMergedUsd === undefined ? 'n/a' : formatUsd(report.perMergedUsd)],
    ...(report.skipped > 0 ? [['skipped', skipped]] : []),
  ];
  const out = (rows: string[][]) => {
    for (const line of table(rows)) io.stdout(`${line}\n`);
  };
  out(facts as string[][]);
  io.stdout('\n');
  out([
    ['workflow', 'runs', 'spend', 'share', 'p10', 'p50', 'p90'],
    ...report.workflows.map((w) => [
      w.workflow,
      String(w.runs),
      formatUsd(w.usd),
      percent(w.share),
      formatUsd(w.p10),
      formatUsd(w.p50),
      formatUsd(w.p90),
    ]),
  ]);
  io.stdout('\n');
  out([
    ['stage', 'calls', 'spend', '$/call', 'turns/call'],
    ...report.stages.map((s) => [
      `${s.workflow} ${s.stage}`,
      String(s.calls),
      formatUsd(s.usd),
      formatUsd(s.usdPerCall),
      s.turnsPerCall.toFixed(1),
    ]),
  ]);
  const more = report.stagesTotal - report.stages.length;
  if (more > 0) io.stdout(`and ${more} more: --top ${report.stagesTotal} lists them\n`);
  io.stdout('\n');
  out([
    ['model', 'sessions', 'spend', 'share'],
    ...report.models.map((m) => [m.model, String(m.sessions), formatUsd(m.usd), percent(m.share)]),
  ]);
  return EXIT_OK;
}
