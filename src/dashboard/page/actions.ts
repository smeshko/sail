// What each view `data-action` does, as one function of the store apiece, and `dispatch()`, the delegated click's rule.
// An action of the registry (`action-registry.ts`) is carried out by the actor (`act.ts`), which drops any confirmation
// but its own. An item's menu and a run's menu shut by the rules below. No
// action opens a socket: what needs one goes through `streams.ts`, and what posts goes through the actor.

import { actionOf } from './action-registry';
import type { Region } from './host';
import { listRepos } from './index-model';
import { historyWorkflows, VIEWS, type ViewName } from './list-model';
import { syncUrl } from './location';
import { closeMenu, runRow } from './menu';
import {
  cleanSelected,
  closeFile,
  openCostReport,
  openedOutputKeys,
  openFile,
  openTicketView,
  readCost,
  readLog,
  readOutput,
  readPrompt,
  selectCard,
  setLens,
} from './reads';
import { FILTER_KEY, LIST_KEY, THEME_KEY } from './saved';
import { cursorToOpen, keepSelection, selectFirst } from './selection';
import type { Store } from './store';
import { closeDetail, reopenQueue, selectRun } from './streams';
import { ticketId, ticketView } from './ticket-model';
import { dismissToast, endMissing, toast, undoToast } from './toast';
import { COST_WINDOWS, FILTERS, type InspectorTab, LENSES, TABS, THEMES, type TimelineFilter } from './ui-state';

/** How long a copy button says whether its copy took. */
export const COPIED_MS = 3000;

/** A read of the offers of an older selection is dropped when it answers, and its `checking…` goes. */
function dropSelectionRead(store: Store) {
  store.selectionRead++;
  delete store.ui.underway.selection;
}

/**
 * Switches the list to `view` as a change of view does: the view opens with its first row and the keys walk its list
 * (ADW-535), and its filter, History's status and workflow, its selection and that selection's read and its cursor go.
 */
function switchView(store: Store, view: ViewName) {
  const { ui } = store;
  ui.view = view;
  store.deselected = false;
  ui.pane = 'list';
  ui.listFilter = '';
  delete ui.historyStatus;
  delete ui.historyWorkflow;
  ui.listSelected = [];
  dropSelectionRead(store);
  delete ui.listCursor;
  // The filter field gives up what was typed in it, so it reads as empty as the filter now is.
  store.fresh.add('list');
}

export type Action = (store: Store, data: Record<string, string>) => void;

/** The clicks that open a run or queue in the centre, and so give it the keys: a list row's, or a link to a run. */
const OPENS = new Set(['select-run', 'select-queue', 'select-ticket', 'select-cost', 'open-cost-today', 'open']);

/**
 * Applies a change to what the list shows, selecting the first row left when it dropped the open row. It writes no URL:
 * a chosen repository, status or workflow is a person's selection, which the push at the end of `dispatch` writes as one
 * entry, and typing in the filter field replaces the current entry itself, once it has called this.
 */
function narrowList(store: Store, change: () => void, ...also: Region[]) {
  keepSelection(store, change);
  store.mark('list', 'main', ...also);
}

/** Selects the card `by` places from the selected one. */
export function step(store: Store, by: number) {
  const { ui } = store;
  const cards = store.run?.model.cards ?? [];
  const at = cards.findIndex((entry) => entry.key === ui.key);
  const next = cards[at < 0 ? 0 : at + by];
  if (next !== undefined) selectCard(store, next.key);
}

export function leaveQueue(store: Store) {
  const { ui } = store;
  if (ui.queue === undefined && ui.cost === undefined && ui.ticket === undefined) return;
  delete ui.queue;
  delete ui.cost;
  delete ui.ticket;
  store.mark('list', 'main', 'inspector', 'status');
}

/** Shuts the folded sidebar, when it is open. */
export function shutSidebar(store: Store) {
  if (!store.ui.sidebar) return;
  store.ui.sidebar = false;
  store.host.setSidebar(false);
}

export const actions: Record<string, Action> = {
  'select-run': (store, data) => {
    if (data.repo === undefined || data.run === undefined) return;
    leaveQueue(store);
    selectRun(store, data.repo, data.run);
  },
  'select-queue': (store, data) => {
    if (data.queue === undefined) return;
    reopenQueue(store, data.queue);
    delete store.ui.cost;
    delete store.ui.ticket;
    store.ui.queue = data.queue;
    store.deselected = false;
    store.revealOpen = true;
    store.mark('list', 'main', 'inspector', 'status');
  },
  'select-ticket': (store, data) => {
    if (data.repo === undefined || data.ticket === undefined) return;
    // Only a ticket the index lists opens, as from the URL: another would leave the run drawn under a ticket= (review R2).
    if (ticketView(listRepos(store.index ?? [], store.host.now()), ticketId(data.repo, data.ticket)) === undefined)
      return;
    endMissing(store);
    openTicketView(store, ticketId(data.repo, data.ticket));
    store.deselected = false;
    store.revealOpen = true;
    store.mark('list', 'main', 'inspector', 'status');
  },
  'select-cost': (store, data) => {
    if (data.repo === undefined) return;
    endMissing(store);
    openCostReport(store, data.repo);
    store.deselected = false;
    store.revealOpen = true;
    store.mark('list', 'main', 'inspector', 'status');
  },
  'open-cost-today': (store) => {
    const { ui } = store;
    const repos = listRepos(store.index ?? [], store.host.now()).map((repo) => repo.name);
    // The repository open now: its cost report, run, queue or ticket, else the one the list filters on, else the first.
    const open = [ui.cost, store.run?.repo, ui.queue?.split('/')[0], ui.ticket?.split('/')[0], ui.repoFilter].find(
      (name) => name !== undefined && repos.includes(name),
    );
    const repo = open ?? repos[0];
    switchView(store, 'cost');
    ui.costSince = 'today';
    if (repo !== undefined) {
      endMissing(store);
      openCostReport(store, repo);
    }
    store.revealOpen = true;
    store.mark('sidebar', 'list', 'main', 'inspector', 'status');
  },
  'cost-since': (store, data) => {
    const window = COST_WINDOWS.find((each) => each === data.since);
    if (window === undefined || store.ui.cost === undefined) return;
    store.ui.costSince = window;
    readCost(store);
  },
  'cost-refresh': (store) => readCost(store),
  'select-card': (store, data) => selectCard(store, data.key, undefined, true),
  open: (store, data) => {
    if (data.repo === undefined || data.run === undefined) return;
    leaveQueue(store);
    selectRun(store, data.repo, data.run);
    const tab = (TABS as readonly string[]).includes(data.tab ?? '') ? (data.tab as InspectorTab) : 'overview';
    if (data.key !== undefined) selectCard(store, data.key, tab, false);
  },
  lens: (store, data) => {
    const lens = LENSES.find((each) => each === data.lens);
    if (lens === undefined) return;
    setLens(store, lens);
  },
  'close-timeline': (store) => {
    store.ui.timeline = false;
    store.mark('main');
  },
  'open-file': (store, data) => {
    if (data.name !== undefined && data.path !== undefined)
      openFile(store, data.name, data.path, undefined, data.against);
  },
  'close-file': (store) => closeFile(store),
  'step-card': (store, data) => step(store, Number(data.by) < 0 ? -1 : 1),
  'toggle-tool': (store, data) => {
    const call = data.call;
    if (call === undefined) return;
    store.ui.opened = store.ui.opened.includes(call)
      ? store.ui.opened.filter((each) => each !== call)
      : [...store.ui.opened, call];
    if (openedOutputKeys(store).some((key) => store.outputs?.[key] === undefined)) readOutput(store);
    store.mark('main');
  },
  'select-turn': (store, data) => {
    if (!/^\d+$/.test(data.turn ?? '')) return;
    store.ui.turn = Number(data.turn);
    store.ui.follow = false;
    store.revealTurn = true;
    store.mark('main', 'inspector');
  },
  'toggle-filter': (store, data) => {
    if (!(FILTERS as readonly string[]).includes(data.filter ?? '')) return;
    const kind = data.filter as TimelineFilter;
    const hidden = store.ui.hidden.includes(kind)
      ? store.ui.hidden.filter((each) => each !== kind)
      : [...store.ui.hidden, kind];
    store.ui.hidden = FILTERS.filter((each) => hidden.includes(each));
    store.host.save(FILTER_KEY, store.ui.hidden.join(','));
    store.mark('main');
  },
  'show-all': (store) => {
    store.ui.hidden = [];
    store.host.save(FILTER_KEY, '');
    store.mark('main');
  },
  tab: (store, data) => {
    if (!(TABS as readonly string[]).includes(data.tab ?? '')) return;
    store.ui.tab = data.tab as InspectorTab;
    if (store.ui.tab === 'log') readLog(store);
    if (store.ui.tab === 'agent') readPrompt(store);
    store.mark('inspector');
  },
  stream: (store, data) => {
    if (data.stream === undefined) return;
    store.ui.stream = data.stream;
    store.log = undefined;
    readLog(store);
    store.mark('inspector');
  },
  'log-step': (store, data) => {
    if (data.step === undefined) return;
    store.ui.step = data.step;
    delete store.ui.stream;
    store.log = undefined;
    readLog(store);
    store.mark('inspector');
  },
  'select-view': (store, data) => {
    if (!(VIEWS as readonly string[]).includes(data.view ?? '')) return;
    switchView(store, data.view as ViewName);
    store.mark('sidebar', 'list', 'main');
    selectFirst(store);
  },
  'filter-repo': (store, data) => {
    const { repo } = data;
    if (repo === undefined) return;
    narrowList(
      store,
      () => {
        if (store.ui.repoFilter === repo) delete store.ui.repoFilter;
        else store.ui.repoFilter = repo;
        // A workflow the narrowed repository has no finished run of is dropped, and the controls take the markup's values.
        const { historyWorkflow } = store.ui;
        if (
          historyWorkflow !== undefined &&
          !historyWorkflows(listRepos(store.index ?? [], store.host.now()), store.ui.repoFilter).includes(
            historyWorkflow,
          )
        ) {
          delete store.ui.historyWorkflow;
        }
        store.fresh.add('list');
      },
      'sidebar',
    );
  },
  'toggle-list-group': (store, data) => {
    const group = data.group ?? '';
    store.ui.listFolded = store.ui.listFolded.includes(group)
      ? store.ui.listFolded.filter((each) => each !== group)
      : [...store.ui.listFolded, group];
    store.host.save(LIST_KEY, JSON.stringify(store.ui.listFolded));
    store.mark('list');
  },
  'close-detail': (store) => {
    closeDetail(store);
    store.deselected = true;
  },
  // What was typed in the list's filter field, which `onInput` delivers under the field's name.
  'list-filter': (store, data) => {
    narrowList(store, () => {
      store.ui.listFilter = data.value ?? '';
    });
    syncUrl(store, false);
  },
  // What was chosen in History's status and workflow controls; a value that is no status is ignored.
  'filter-status': (store, data) => {
    if (data.value !== 'failed' && data.value !== 'completed' && data.value !== '') return;
    const { value } = data;
    narrowList(store, () => {
      if (value === '') delete store.ui.historyStatus;
      else store.ui.historyStatus = value;
    });
  },
  'filter-workflow': (store, data) => {
    narrowList(store, () => {
      if (data.value === undefined || data.value === '') delete store.ui.historyWorkflow;
      else store.ui.historyWorkflow = data.value;
    });
  },
  // `x` marks or unmarks a History run row, by its row id.
  'toggle-select': (store, data) => {
    const row = data.row;
    if (row === undefined || store.ui.view !== 'history') return;
    const { listSelected } = store.ui;
    store.ui.listSelected = listSelected.includes(row)
      ? listSelected.filter((each) => each !== row)
      : [...listSelected, row];
    store.mark('list');
  },
  'clear-selection': (store) => {
    dropSelectionRead(store);
    if (store.ui.listSelected.length === 0) return store.mark('list');
    store.ui.listSelected = [];
    store.mark('list');
  },
  'clean-selected': (store) => cleanSelected(store),
  'item-menu': (store, data) => {
    if (store.ui.itemMenu === data.item || data.item === undefined) delete store.ui.itemMenu;
    else store.ui.itemMenu = data.item;
    store.mark('main');
  },
  // A run's ⋯ opens it and its menu under its row; on the open menu's run, it shuts the menu.
  'run-menu': (store, data) => {
    const { repo, run: runId } = data;
    if (repo === undefined || runId === undefined) return;
    const at = data.at === 'header' ? 'header' : 'row';
    // A dialog open for a run closes with nothing sent when its menu is toggled or another run's opened.
    if (store.actor.dialogFor()?.kind === 'run') store.actor.cancel();
    if (
      store.ui.runMenu?.runId === runId &&
      store.ui.runMenu.at === at &&
      store.ui.queue === undefined &&
      store.run?.repo === repo &&
      store.run.runId === runId
    ) {
      delete store.ui.runMenu;
      store.mark('list', 'main');
      return;
    }
    actions['select-run']?.(store, data);
    store.ui.runMenu = { runId, at };
    store.mark('list', 'main');
  },
  'toggle-queue-events': (store) => {
    store.ui.queueEvents = !store.ui.queueEvents;
    store.mark('main');
  },
  'toggle-queue-section': (store, data) => {
    const section = data.section;
    if (!section) return;
    store.ui.folded = store.ui.folded.includes(section)
      ? store.ui.folded.filter((id) => id !== section)
      : [...store.ui.folded, section];
    store.mark('main');
  },
  'toggle-inspector': (store) => {
    store.ui.pinned = !store.ui.pinned;
    store.mark('inspector');
  },
  // The inspector's own close button, for a pointer under 1210px where it lies over the centre: it unpins it and
  // deselects its card, as `i` and Esc do.
  'close-inspector': (store) => {
    store.ui.pinned = false;
    if (store.ui.key !== undefined) selectCard(store, undefined);
    store.mark('inspector');
  },
  'toggle-sidebar': (store) => {
    store.ui.sidebar = !store.ui.sidebar;
    store.host.setSidebar(store.ui.sidebar);
  },
  'toggle-theme': (store) => {
    store.ui.theme = THEMES[(THEMES.indexOf(store.ui.theme) + 1) % THEMES.length] ?? 'dark';
    store.host.save(THEME_KEY, store.ui.theme);
    store.host.setTheme(store.ui.theme);
  },
  'toggle-follow': (store) => {
    store.ui.follow = !store.ui.follow;
    store.mark('main', 'inspector');
  },
  // Copies the page's URL, and says in a toast whether the clipboard took it.
  'copy-link': (store) => {
    const { host } = store;
    void host.copy(host.href()).then((copied) => {
      if (store.stopped) return;
      if (copied) toast(store, 'ok', 'copy link', "copied this page's link");
      else toast(store, 'bad', 'copy link', 'the link could not be copied');
    });
  },
  copy: (store, data) => {
    const { text } = data;
    if (text === undefined) return;
    void store.host.copy(text).then((copied) => {
      if (store.stopped) return;
      // The button says for a moment whether it took; a second copy starts the moment over.
      if (store.copiedTimer !== undefined) store.host.cancel(store.copiedTimer);
      store.ui.copied = { text, ok: copied };
      store.copiedTimer = store.host.later(() => {
        store.copiedTimer = undefined;
        delete store.ui.copied;
        store.mark('main');
      }, COPIED_MS);
      store.mark('main');
      if (copied) toast(store, 'ok', 'copy', `copied ${text}`);
      else toast(store, 'bad', 'copy', 'the clipboard refused it');
    });
  },
  'menu-run': (store, data) => runRow(store, Number(data.row)),
  'menu-close': (store) => closeMenu(store),
  // The shortcut sheet's backdrop: a click outside the sheet closes it.
  'close-sheet': (store) => {
    store.ui.sheet = false;
    store.mark('menu');
  },
  'dialog-confirm': (store) => store.actor.confirm(),
  'dialog-cancel': (store) => store.actor.cancel(),
  // A field of the dialog changed: its lines follow it.
  'dialog-change': (store) => store.actor.changed(),
  'dismiss-toast': (store, data) => dismissToast(store, Number(data.toast)),
  'undo-toast': (store, data) => undoToast(store, Number(data.toast)),
};

export function dispatch(store: Store, action: string, data: Record<string, string>) {
  const { ui } = store;
  const def = actionOf(action);
  // A registry action is carried out by the actor. An item's menu shuts on any click but its ⋯, which toggles it, an
  // item's confirmed action, whose dialog opens over it, and the dialog's own buttons. A run's menu shuts on any click
  // but a run action, a run's ⋯, which handles its own, and the dialog's buttons.
  const acts = def !== undefined;
  const runAction = def?.appliesTo.includes('run') ?? false;
  const confirming = def?.appliesTo.includes('item') === true && def.tier === 'confirmed';
  const dialogClick = action === 'dialog-confirm' || action === 'dialog-cancel' || action === 'dialog-change';
  const shuts = ui.itemMenu !== undefined && action !== 'item-menu' && !confirming && !dialogClick;
  const shutsRun = ui.runMenu !== undefined && !runAction && action !== 'run-menu' && !dialogClick;
  // The folded sidebar shuts on any action but its own button. A view or a repository chosen in it closes the open run
  // or queue, which hides the list under 800px, so the choice shows.
  if (ui.sidebar && (action === 'select-view' || action === 'filter-repo')) closeDetail(store);
  if (action !== 'toggle-sidebar') shutSidebar(store);
  if (shuts) delete ui.itemMenu;
  if (shutsRun) delete ui.runMenu;
  if (shuts || shutsRun) store.mark('main', 'list');
  if (acts) store.actor.act(action, data);
  else actions[action]?.(store, data);
  // The list's cursor goes to the row opened, and the centre takes the keys even from a click on the row open already,
  // which draws nothing else.
  if (OPENS.has(action)) cursorToOpen(store);
  if (OPENS.has(action) && ui.pane !== 'centre') {
    ui.pane = 'centre';
    store.mark();
  }
  syncUrl(store, true);
}
