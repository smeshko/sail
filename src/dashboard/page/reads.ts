// What the page reads over REST for the selection: a call's result and log, a script command's output, a file for the
// drawer and what the open run offers. Each read drops its answer when the selection has moved on or a newer read of
// the same kind has been asked for, and a running call's log and output are read again at most once a second.
import type { CostReport } from '../../engine/cost';
import type { RunActions } from '../actions';
import type { TicketStory } from '../ticket-story';
import type { Subject } from './action-registry';
import { isMarkdown } from './drawer-view';
import type { Region } from './host';
import { listRepos, statusOf } from './index-model';
import { type Loaded, logTarget } from './inspector-view';
import { selectedRows, shownGroups } from './list-model';
import type { OpenRun, Store } from './store';
import { parseTicketId } from './ticket-model';
import { outputKey, scriptId } from './timeline-view';
import type { InspectorTab, Lens } from './ui-state';

export const LOG_REFRESH_MS = 1000;

const enc = encodeURIComponent;

const callPath = (open: OpenRun, key: string) =>
  `/api/repos/${enc(open.repo)}/runs/${enc(open.runId)}/calls/${enc(key)}`;

/**
 * Reads the `result.json` output of each settled call of the open run that has none yet, for the flow lens. A call's
 * end drops its entry, since a corrective try writes its own result.json, and a model followed again drops them all.
 */
export function readCallOutputs(store: Store) {
  const open = store.run;
  if (open === undefined || store.ui.lens !== 'flow') return;
  const outputs = open.callOutputs ?? {};
  open.callOutputs = outputs;
  for (const card of open.model.cards) {
    if (card.state !== 'settled' || card.resultPath === undefined || outputs[card.key] !== undefined) continue;
    const key = card.key;
    const asked: Loaded<unknown> = { state: 'loading' };
    outputs[key] = asked;
    void store.host.get(`${callPath(open, key)}/result`).then((answer) => {
      // A read a corrective try's end, a reconnect or another run has since replaced is dropped (review R1).
      if (store.run !== open || open.callOutputs !== outputs || outputs[key] !== asked) return;
      let read: Loaded<unknown> = { state: 'missing' };
      if (answer.status === 200) {
        try {
          read = { state: 'loaded', value: (JSON.parse(answer.body) as { output?: unknown }).output };
        } catch {}
      }
      outputs[key] = read;
      store.mark('main');
    });
  }
}

/** Sets the run view's lens and, for the flow lens, reads the calls' outputs it draws. */
export function setLens(store: Store, lens: Lens) {
  store.ui.lens = lens;
  store.mark('main');
  readCallOutputs(store);
}

export function readResult(store: Store) {
  const { ui, host } = store;
  const open = store.run;
  const key = ui.key;
  if (open === undefined || key === undefined) return;
  const asked = ++store.resultRead;
  const forSelection = store.selection;
  store.result = { state: 'loading' };
  void host.get(`${callPath(open, key)}/result`).then((answer) => {
    if (asked !== store.resultRead || forSelection !== store.selection) return;
    if (answer.status === 200) {
      try {
        store.result = { state: 'loaded', value: JSON.parse(answer.body) as unknown };
      } catch {
        store.result = { state: 'missing', message: 'result.json is not JSON' };
      }
    } else store.result = { state: 'missing' };
    store.mark('inspector');
  });
}

/** Reads the selected agent call's `prompt.md`, raw, for the agent tab, dropping an answer the page has moved on from. */
export function readPrompt(store: Store) {
  const { ui, host } = store;
  const open = store.run;
  const card = open?.model.cards.find((entry) => entry.key === ui.key);
  const path = card?.prompt?.path;
  if (open === undefined || path === undefined) return;
  const asked = ++store.promptRead;
  const forSelection = store.selection;
  store.promptFor = path;
  store.prompt = { state: 'loading' };
  void host.get(`/api/repos/${enc(open.repo)}/runs/${enc(open.runId)}/file?path=${enc(path)}`).then((answer) => {
    if (asked !== store.promptRead || forSelection !== store.selection) return;
    store.prompt = answer.status === 200 ? { state: 'loaded', value: answer.body } : { state: 'missing' };
    store.mark('inspector');
  });
}

export function readLog(store: Store) {
  const { ui, host } = store;
  const open = store.run;
  const key = ui.key;
  const card = open?.model.cards.find((entry) => entry.key === key);
  if (open === undefined || key === undefined || card === undefined) return;
  const target = logTarget(card, ui);
  const stream = ui.stream !== undefined && target.streams.includes(ui.stream) ? ui.stream : target.streams[0];
  if (stream === undefined) return;
  const asked = ++store.logRead;
  const forSelection = store.selection;
  store.lastLogRead = host.now();
  if (target.key !== store.logFor) store.log = undefined;
  store.logFor = target.key;
  if (store.log === undefined) store.log = { state: 'loading' };
  void host.get(`${callPath(open, target.key)}/log?stream=${enc(stream)}`).then((answer) => {
    if (asked !== store.logRead || forSelection !== store.selection) return;
    store.log = answer.status === 200 ? { state: 'loaded', value: answer.body } : { state: 'missing' };
    store.mark('inspector');
  });
}

/** Reads a running call's log again, at most once a second, and at once when the log tab has moved to its next step. */
export function refreshLog(store: Store) {
  const { ui, host } = store;
  const card = store.run?.model.cards.find((entry) => entry.key === ui.key);
  if (card !== undefined && logTarget(card, ui).key !== store.logFor) {
    if (store.logTimer !== undefined) host.cancel(store.logTimer);
    store.logTimer = undefined;
    return readLog(store);
  }
  if (store.logTimer !== undefined) return;
  const wait = Math.max(0, store.lastLogRead + LOG_REFRESH_MS - host.now());
  if (wait === 0) return readLog(store);
  store.logTimer = host.later(() => {
    store.logTimer = undefined;
    readLog(store);
  }, wait);
}

/** The read keys of the selected call's opened script rows. */
export function openedOutputKeys(store: Store): string[] {
  const { ui } = store;
  const card = store.run?.model.cards.find((entry) => entry.key === ui.key);
  if (card === undefined) return [];
  return card.timeline
    .filter((entry) => entry.kind === 'script')
    .filter((_, index) => ui.opened.includes(scriptId(index)))
    .map((entry) => outputKey(card, entry));
}

/** Reads stdout and stderr for opened script rows and keys already read. */
export function readOutput(store: Store) {
  const { ui, host } = store;
  const open = store.run;
  const key = ui.key;
  if (open === undefined || key === undefined) return;
  const asked = ++store.outputRead;
  const forSelection = store.selection;
  store.lastOutputRead = host.now();
  store.outputs ??= {};
  const keys = new Set([...Object.keys(store.outputs), ...openedOutputKeys(store)]);
  for (const key of keys) {
    store.outputs[key] ??= { stdout: { state: 'loading' }, stderr: { state: 'loading' } };
    const output = store.outputs[key];
    for (const stream of ['stdout', 'stderr'] as const) {
      void host.get(`${callPath(open, key)}/log?stream=${stream}`).then((answer) => {
        if (asked !== store.outputRead || forSelection !== store.selection || store.outputs === undefined) return;
        output[stream] = answer.status === 200 ? { state: 'loaded', value: answer.body } : { state: 'missing' };
        store.mark('main');
      });
    }
  }
}

/** Reads a running call's output again, at most once a second. */
export function refreshOutput(store: Store) {
  const { host } = store;
  if (store.outputTimer !== undefined) return;
  const wait = Math.max(0, store.lastOutputRead + LOG_REFRESH_MS - host.now());
  if (wait === 0) return readOutput(store);
  store.outputTimer = host.later(() => {
    store.outputTimer = undefined;
    readOutput(store);
  }, wait);
}

export function clearCall(store: Store) {
  const { host } = store;
  store.selection++;
  store.result = undefined;
  store.log = undefined;
  store.prompt = undefined;
  store.promptFor = undefined;
  store.promptRead++;
  store.outputs = undefined;
  if (store.logTimer !== undefined) host.cancel(store.logTimer);
  store.logTimer = undefined;
  if (store.outputTimer !== undefined) host.cancel(store.outputTimer);
  store.outputTimer = undefined;
}

/** Selects the call `key`, or none. `timeline` opens its timeline, or goes back to the cards; left out, keeps either. */
export function selectCard(store: Store, key: string | undefined, tab?: InspectorTab, timeline?: boolean) {
  const { ui } = store;
  clearCall(store);
  if (key === undefined) delete ui.key;
  else ui.key = key;
  delete ui.stream;
  delete ui.step;
  ui.opened = [];
  delete ui.turn;
  if (tab !== undefined) ui.tab = tab;
  if (timeline !== undefined) ui.timeline = timeline;
  if (key === undefined) ui.timeline = false;
  const place = store.run?.model.cards.findIndex((entry) => entry.key === key) ?? -1;
  if (place >= 0) ui.cursor = place;
  store.cursorPending = key !== undefined && place < 0;
  if (key !== undefined) {
    readResult(store);
    if (ui.tab === 'log') readLog(store);
    if (ui.tab === 'agent') readPrompt(store);
  }
  store.mark('main', 'inspector');
}

export function closeFile(store: Store) {
  const { ui } = store;
  if (ui.file === undefined) return;
  delete ui.file;
  store.doc = undefined;
  store.docAgainst = undefined;
  store.docRead++;
  store.mark('drawer');
}

/** Opens `path` in the drawer. `onMissing` is called when the latest read of it answers other than 200. */
export function openFile(store: Store, name: string, path: string, onMissing?: () => void, against?: string) {
  const { ui, host } = store;
  const open = store.run;
  if (open === undefined) return;
  ui.file = against === undefined ? { name, path } : { name, path, against };
  store.doc = { state: 'loading' };
  store.docAgainst = against === undefined ? undefined : { state: 'loading' };
  const asked = ++store.docRead;
  // A diff compares the files' own text, so neither is read as HTML.
  const as = isMarkdown(path) && against === undefined ? '&as=html' : '';
  const fileOf = (each: string, suffix: string) =>
    `/api/repos/${enc(open.repo)}/runs/${enc(open.runId)}/file?path=${enc(each)}${suffix}`;
  void host.get(fileOf(path, as)).then((answer) => {
    if (asked !== store.docRead) return;
    store.doc = answer.status === 200 ? { state: 'loaded', value: answer.body } : { state: 'missing' };
    store.mark('drawer');
    if (answer.status !== 200) onMissing?.();
  });
  if (against !== undefined) {
    void host.get(fileOf(against, '')).then((answer) => {
      if (asked !== store.docRead) return;
      store.docAgainst = answer.status === 200 ? { state: 'loaded', value: answer.body } : { state: 'missing' };
      store.mark('drawer');
    });
  }
  store.mark('drawer');
}

/** The open run's status, summary problem and its queue items' states: what its actions depend on that the index shows. */
export function offerSignature(store: Store, open: OpenRun) {
  const repo = store.index?.find((each) => each.name === open.repo);
  const item = repo?.runs.find((each) => each.runId === open.runId);
  const queued = (repo?.queues ?? []).flatMap((view) =>
    (view.queue?.items ?? [])
      .filter((each) => each.runId === open.runId)
      .map((each) => `${view.workflow}:${each.state}:${each.retryAt ?? ''}`),
  );
  return `${item === undefined ? '' : statusOf(item)}|${queued.join(',')}|${item?.problem ?? ''}`;
}

/**
 * Marks what draws offers: the list, the regions `also` names (the open run's view header draws its offers in `main`),
 * and the command menu while it is open, which draws its rows from them.
 */
export function markOffers(store: Store, ...also: Region[]): void {
  if (store.ui.menu === undefined) store.mark('list', ...also);
  else store.mark('list', ...also, 'menu');
}

/** Reads the open repository's cost report for the window chosen, dropping an answer the page has moved on from. */
export function readCost(store: Store) {
  const { ui, host } = store;
  const repo = ui.cost;
  if (repo === undefined) return;
  const since = ui.costSince;
  const asked = ++store.costRead;
  store.cost = { repo, since, state: 'loading' };
  store.mark('main', 'status');
  void host.get(`/api/repos/${enc(repo)}/cost?since=${enc(since)}`).then((answer) => {
    if (asked !== store.costRead || store.stopped || ui.cost !== repo || ui.costSince !== since) return;
    let body: { error?: string } | CostReport | undefined;
    try {
      body = JSON.parse(answer.body) as { error?: string } | CostReport;
    } catch {
      body = undefined;
    }
    if (answer.status === 200 && body !== undefined && 'totalUsd' in body)
      store.cost = { repo, since, state: 'loaded', report: body };
    else {
      const message = body !== undefined && 'error' in body ? body.error : undefined;
      store.cost = {
        repo,
        since,
        state: 'failed',
        message: message ?? `the cost report could not be read (${answer.status})`,
      };
    }
    store.mark('main', 'status');
  });
}

/** Reads the open ticket's story, dropping an answer once another ticket is open or a newer read was asked. */
export function readTicketStory(store: Store, keep = false) {
  const { ui, host } = store;
  const id = ui.ticket;
  const parsed = id === undefined ? undefined : parseTicketId(id);
  if (id === undefined || parsed === undefined) return;
  const asked = ++store.ticketStoryRead;
  // A refresh keeps the story drawn until the new one answers.
  if (!(keep && store.ticketStory?.id === id && store.ticketStory.state === 'loaded')) {
    store.ticketStory = { id, state: 'loading' };
    store.mark('main');
  }
  void host.get(`/api/repos/${enc(parsed.repo)}/tickets/${enc(parsed.ticketKey)}/story`).then((answer) => {
    if (asked !== store.ticketStoryRead || store.stopped || ui.ticket !== id) return;
    let body: { error?: string } | TicketStory | undefined;
    try {
      body = JSON.parse(answer.body) as { error?: string } | TicketStory;
    } catch {
      body = undefined;
    }
    if (answer.status === 200 && body !== undefined && 'lines' in body && 'questions' in body)
      store.ticketStory = { id, state: 'loaded', story: body };
    else {
      const message = body !== undefined && 'error' in body ? body.error : undefined;
      store.ticketStory = {
        id,
        state: 'failed',
        message: message ?? `the story could not be read (${answer.status})`,
      };
    }
    store.mark('main');
  });
}

/** Opens the ticket view of `id` in the centre in place of a queue or cost report, reading its story unless that view was open already. */
export function openTicketView(store: Store, id: string) {
  const { ui } = store;
  const was = ui.ticket;
  delete ui.queue;
  delete ui.cost;
  ui.ticket = id;
  // A view already open keeps its story; opening it again reads it again.
  if (was === id && store.ticketStory?.id === id && store.ticketStory.state !== 'failed') return;
  readTicketStory(store);
}

/** Opens `repo`'s cost report in the centre in place of a queue, reading it unless it is open and read already. */
export function openCostReport(store: Store, repo: string) {
  const { ui } = store;
  const was = ui.cost;
  delete ui.queue;
  delete ui.ticket;
  ui.cost = repo;
  if (was === repo && store.cost?.repo === repo && store.cost.since === ui.costSince && store.cost.state !== 'failed')
    return;
  readCost(store);
}

export function readOffers(store: Store) {
  const { host } = store;
  const open = store.run;
  if (open === undefined) return;
  const asked = ++store.offersRead;
  store.offersFor = offerSignature(store, open);
  void host.get(`/api/repos/${enc(open.repo)}/runs/${enc(open.runId)}/actions`).then((answer) => {
    if (asked !== store.offersRead || store.stopped) return;
    store.offers = undefined;
    if (answer.status === 200) {
      try {
        store.offers = JSON.parse(answer.body) as RunActions;
      } catch {
        // An answer that isn't JSON offers nothing.
      }
    }
    markOffers(store, 'main');
  });
}

/**
 * Reads what `subject` offers when it is a run that is not the open one, into `store.subjectOffers`, dropping an answer
 * a newer read replaced. The open run's offers are `store.offers`, and any other subject's are the index's. Answers
 * the read, settled once its answer is kept or dropped, or undefined when there is nothing to read.
 */
export function readSubjectOffers(store: Store, subject: Subject): Promise<void> | undefined {
  if (subject.kind !== 'run') return undefined;
  if (store.run?.repo === subject.repo && store.run.runId === subject.runId) return undefined;
  const asked = ++store.subjectOffersRead;
  const { repo, runId } = subject;
  store.subjectOffers = { repo, runId, offers: undefined };
  return store.host.get(`/api/repos/${enc(repo)}/runs/${enc(runId)}/actions`).then((answer) => {
    if (asked !== store.subjectOffersRead || store.stopped) return;
    let offers: RunActions | undefined;
    if (answer.status === 200) {
      try {
        offers = JSON.parse(answer.body) as RunActions;
      } catch {
        // An answer that isn't JSON offers nothing.
      }
    }
    store.subjectOffers = { repo, runId, offers };
    markOffers(store);
  });
}

/**
 * Clean over the selection: reads the actions of each selected run the list shows, together, while the head says
 * `checking n runs…`, then hands what they offer to the actor, which asks once. A read that a later one or a change of
 * the selection outran, a filter that changed which selected rows show included, is dropped and keeps the marks.
 */
export function cleanSelected(store: Store) {
  const { ui, host } = store;
  /** The selected rows the list shows now, in order. */
  const shown = () =>
    selectedRows(shownGroups(ui.view, listRepos(store.index ?? [], host.now()), ui, host.now()), ui.listSelected);
  const idsOf = (each: readonly { id: string }[]) => each.map((row) => row.id).join('\n');
  const rows = shown();
  const ids = idsOf(rows);
  if (rows.length === 0) return;
  const asked = ++store.selectionRead;
  ui.underway.selection = `checking ${rows.length} ${rows.length === 1 ? 'run' : 'runs'}…`;
  store.mark('list');
  const reads = rows.map(async (row) => {
    const subject = { kind: 'run', repo: row.repo, runId: row.run.runId } as const;
    const answer = await host.get(`/api/repos/${enc(row.repo)}/runs/${enc(row.run.runId)}/actions`);
    let offers: RunActions | undefined;
    if (answer.status === 200) {
      try {
        offers = JSON.parse(answer.body) as RunActions;
      } catch {
        // An answer that isn't JSON offers nothing.
      }
    }
    return { subject, offers };
  });
  void Promise.all(reads).then((runs) => {
    if (asked !== store.selectionRead || store.stopped) return;
    delete ui.underway.selection;
    // A mark, an unmark or a filter that changed the shown selection meanwhile outran the read: it asks nothing.
    if (idsOf(shown()) !== ids) return store.mark('list');
    // A selection the actor took nothing of, as while a run request is out, stays marked for another clean.
    if (store.actor.actSeveral('clean-run', runs)) ui.listSelected = [];
    store.mark('list');
  });
}

/** Cancels the timers a read left, on the page's teardown. */
export function stopReads(store: Store): void {
  if (store.logTimer !== undefined) store.host.cancel(store.logTimer);
  if (store.outputTimer !== undefined) store.host.cancel(store.outputTimer);
}
