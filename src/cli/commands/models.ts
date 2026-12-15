// `sail models`: the model aliases of `project.yaml` by rank, with each one's sessions and spend from this clone's runs.
// The runs come from the cost report (`engine/cost.ts`, which `sail cost` prints) and nothing else: this command reads
// no run directory itself, so `--since` narrows them exactly as `sail cost` does.
//
// A run records the model id a session ran on, not the alias a stage named. So a model's sessions and spend count under
// the first row, in the listing's order, one of whose targets (its first model or a backup) is that model id; two
// aliases on one model id give it all to the first. A model id no alias names gets a row of its own, after the aliases,
// with `-` as its alias. `sessions` counts the sessions the cost report counts under the model.
import { type ModelPrice, readConfig, settingsOf, targetsOf } from '../../engine/config';
import { costReport, parseSince } from '../../engine/cost';
import { findSailDir } from '../../engine/sail-dir';
import { formatIssue } from '../../engine/schemas';
import { EXIT_OK, EXIT_REFUSED, type ExitCode } from '../exit-codes';
import { formatUsd, table } from '../format';
import type { Io, Parsed } from '../index';
import { refuseAs } from './run-workflow';

const COMMAND = 'sail models';
const UNSET = '-';

interface Row {
  alias: string;
  model: string;
  /** Every model id the row's sessions are counted under. */
  models: string[];
  cells: { backups: string; effort: string; rank: string; price: string; note: string };
  sessions: number;
  usd: number;
}

const priceOf = (price: ModelPrice | undefined): string =>
  price === undefined ? UNSET : `${price.input}/${price.output}/${price.cacheRead}/${price.cacheWrite}`;

/** `a`'s place before `b`: by rank ascending, an alias with none after those with, then by name. */
function byRank(
  a: { alias: string; rank: number | undefined },
  b: { alias: string; rank: number | undefined },
): number {
  if (a.rank !== b.rank) return a.rank === undefined ? 1 : b.rank === undefined ? -1 : a.rank - b.rank;
  return a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0;
}

export function models(args: Parsed, io: Io): ExitCode {
  const refuse = refuseAs(io, COMMAND);
  const found = findSailDir(io.cwd);
  if ('refused' in found) return refuse(found.refused);
  const config = readConfig(found.dir);
  if ('issues' in config) {
    for (const issue of config.issues) io.stderr(`${formatIssue({ ...issue, file: '.sail/project.yaml' })}\n`);
    return EXIT_REFUSED;
  }
  const sinceText = args.values.since;
  let since: Date | undefined;
  if (typeof sinceText === 'string') {
    const parsed = parseSince(sinceText, io.now?.() ?? new Date());
    if ('refused' in parsed) return refuse(parsed.refused);
    since = parsed;
  }
  const report = costReport(found.dir, since === undefined ? {} : { since });

  const rows: Row[] = Object.keys(config.models)
    .map((alias) => ({ alias, ...settingsOf(config, alias) }))
    .sort((a, b) => byRank({ alias: a.alias, rank: a.rank }, { alias: b.alias, rank: b.rank }))
    .map(({ alias, effort, price, rank, note }): Row => {
      const [first, ...backups] = targetsOf(config, alias) ?? [];
      const named = (target: { model: string; harness?: string }) =>
        target.harness === undefined ? target.model : `${target.harness}:${target.model}`;
      return {
        alias,
        model: first === undefined ? UNSET : named(first),
        models: [first, ...backups].flatMap((target) => (target === undefined ? [] : [target.model])),
        cells: {
          backups: backups.length === 0 ? UNSET : backups.map(named).join(', '),
          effort: effort ?? UNSET,
          rank: rank === undefined ? UNSET : String(rank),
          price: priceOf(price),
          note: note ?? UNSET,
        },
        sessions: 0,
        usd: 0,
      };
    });
  const unnamed: Row[] = [];
  for (const { model, sessions, usd } of report.models) {
    const row = rows.find((candidate) => candidate.models.includes(model));
    if (row !== undefined) {
      row.sessions += sessions;
      row.usd += usd;
    } else {
      const cells = { backups: UNSET, effort: UNSET, rank: UNSET, price: UNSET, note: UNSET };
      unnamed.push({ alias: UNSET, model, models: [model], cells, sessions, usd });
    }
  }
  const out = [...rows, ...unnamed].map((row) => [
    row.alias,
    row.model,
    row.cells.backups,
    row.cells.effort,
    row.cells.rank,
    row.cells.price,
    String(row.sessions),
    formatUsd(row.usd),
    row.cells.note,
  ]);
  const header = ['alias', 'model', 'backups', 'effort', 'rank', 'price', 'sessions', 'spend', 'note'];
  for (const line of table([header, ...out])) io.stdout(`${line}\n`);
  return EXIT_OK;
}
