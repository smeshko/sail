// Which row the centre shows without being asked. A view opens with its first row selected, on the first load and on a
// change of view; Esc clears the selection until a row is opened or the view changes. Under 800px, where the list and
// the centre are two screens, nothing is selected unasked. The list's cursor goes to the row that is opened, asked or
// not, so the keys go on from it.
import { listRepos } from './index-model';
import { type ListRow, shownGroups } from './list-model';
import { queueId } from './queue-view';
import { openCostReport, selectCard } from './reads';
import { listed, openCost, openQueue, openTicket, type Store } from './store';
import { closeDetail, reopenQueue, selectRun } from './streams';

/** What a row opens: a run, with the call an Inbox row names, a queue, or a repository's cost report. */
export type Opens = { run: { repo: string; runId: string; key?: string } } | { queue: string } | { cost: string };

/** The rows the list shows, those of folded groups left out unless `folded`. */
export function shownRows(store: Store, folded: boolean): ListRow[] {
  const { ui, host } = store;
  return shownGroups(ui.view, listRepos(store.index ?? [], host.now()), ui, host.now(), listed(store))
    .filter((group) => folded || !ui.listFolded.includes(group.id))
    .flatMap((group) => group.rows);
}

/** What a click on `row` opens, or undefined for a row that opens nothing. */
export function opens(row: ListRow): Opens | undefined {
  if (row.kind === 'run') return { run: { repo: row.repo, runId: row.run.runId } };
  if (row.kind === 'queue') return { queue: queueId(row.repo, row.workflow) };
  if (row.kind === 'cost') return { cost: row.repo };
  const { opens: target, workflow } = row.item;
  if (target !== undefined)
    return {
      run: { repo: target.repo, runId: target.runId, ...(target.key === undefined ? {} : { key: target.key }) },
    };
  return workflow === undefined ? undefined : { queue: queueId(row.repo, workflow) };
}

/** Whether the centre shows what `row` opens. */
export function isOpenRow(store: Store, row: ListRow): boolean {
  const { ui } = store;
  const target = opens(row);
  if (target === undefined) return false;
  if ('cost' in target) return ui.cost === target.cost;
  if ('queue' in target) return ui.queue === target.queue;
  return (
    ui.queue === undefined &&
    ui.cost === undefined &&
    ui.ticket === undefined &&
    ui.repo === target.run.repo &&
    ui.runId === target.run.runId
  );
}

/**
 * Puts the list's cursor on the open row the list shows: the one under it already when that one is open, as an Inbox
 * row of a run that has another, else the first.
 */
export function cursorToOpen(store: Store): void {
  const { ui } = store;
  const rows = shownRows(store, true);
  if (rows.some((row) => row.id === ui.listCursor && isOpenRow(store, row))) return;
  const open = rows.find((row) => isOpenRow(store, row));
  if (open === undefined || open.id === ui.listCursor) return;
  ui.listCursor = open.id;
  store.mark('list');
}

/** Opens `row` as a click on it does, and puts the list's cursor on it. */
export function openRow(store: Store, row: ListRow): void {
  const { ui } = store;
  const target = opens(row);
  if (target === undefined) return;
  if ('cost' in target) {
    openCostReport(store, target.cost);
  } else if ('queue' in target) {
    reopenQueue(store, target.queue);
    delete ui.cost;
    delete ui.ticket;
    ui.queue = target.queue;
  } else {
    delete ui.queue;
    delete ui.cost;
    delete ui.ticket;
    selectRun(store, target.run.repo, target.run.runId);
    if (target.run.key !== undefined) selectCard(store, target.run.key, 'overview', false);
  }
  store.deselected = false;
  store.revealOpen = true;
  ui.listCursor = row.id;
  store.mark('list', 'main', 'inspector', 'status');
}

/** Whether the centre shows a run, a queue, a cost report or a ticket view. */
const somethingOpen = (store: Store) =>
  store.run !== undefined ||
  openQueue(store) !== undefined ||
  openCost(store) !== undefined ||
  openTicket(store) !== undefined;

/**
 * Applies `change` to what the list shows, then selects the first row left when the change dropped the open row from
 * the list, or when nothing is open and a person has not closed it. A run the list never showed stays open.
 */
export function keepSelection(store: Store, change: () => void): void {
  if (store.host.narrow()) {
    change();
    return;
  }
  const was = shownRows(store, true).some((row) => isOpenRow(store, row));
  change();
  const is = shownRows(store, true).some((row) => isOpenRow(store, row));
  if ((was && !is) || (!somethingOpen(store) && !store.deselected)) selectFirst(store);
  // The open row, which a filter may have moved, is kept in sight.
  if (somethingOpen(store)) store.revealOpen = true;
}

/**
 * Selects the first row of the view that opens something, unless it is open already, and puts the list's cursor on it;
 * with none, closes what is open so the empty state shows. Nothing is selected under 800px.
 */
export function selectFirst(store: Store): void {
  if (store.host.narrow()) return;
  const first = shownRows(store, false).find((row) => opens(row) !== undefined);
  if (first === undefined) {
    if (somethingOpen(store)) closeDetail(store);
    return;
  }
  if (!isOpenRow(store, first)) openRow(store, first);
  else if (store.ui.listCursor !== first.id) {
    // The row open already, as on a view chosen again, still takes the list's cursor.
    store.ui.listCursor = first.id;
    store.mark('list');
  }
}
