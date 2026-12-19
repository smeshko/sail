// Generates the golden run: the run directory under test/fixtures/runs/, and the four terminal views of its events
// under test/fixtures/terminal/. Then it records and plays back the session sets, and last renders the dashboard's
// views of its recorded fixtures, with the golden run and a played-back run among them, under
// test/fixtures/dashboard/views/. The golden run is what the engine writes for the fixture
// repository's `ticket-to-pr` on `FAKE-1`, on the fakes. Nobody edits it by hand: `bun run golden` rewrites it after a
// change to what a run writes, and test/scripts/golden.test.ts fails while the committed one is stale.
//
// The same run writes the same bytes on every machine, since nothing it records is the machine's: every time is read
// from one clock that steps 100 ms a reading, the run id's random part is fixed bytes, and the commit `open` pushes has
// a fixed author, committer and dates, so its sha is fixed too. One field is left to the machine: `run.json`'s
// `sail.runtime`, the Bun that generated.
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { BUILTINS } from '../src/adapters/index';
import { recordingHarness, writeJournalKeys } from '../src/adapters/recording';
import { runActions } from '../src/dashboard/actions';
import { findRepo, index } from '../src/dashboard/files';
import { actionOf } from '../src/dashboard/page/action-registry';
import { attention } from '../src/dashboard/page/attention';
import { renderCost } from '../src/dashboard/page/cost-view';
import { renderDialog } from '../src/dashboard/page/dialog-view';
import { renderEmpty } from '../src/dashboard/page/empty-view';
import type { SafeHtml } from '../src/dashboard/page/html';
import { listRepos, pollKind, queuePanels } from '../src/dashboard/page/index-model';
import { type Loaded, renderInspector } from '../src/dashboard/page/inspector-view';
import { groupsOf, VIEWS as LIST_VIEWS, shownGroups, viewCounts } from '../src/dashboard/page/list-model';
import { renderList } from '../src/dashboard/page/list-view';
import { menuRows } from '../src/dashboard/page/menu-model';
import { renderMenu } from '../src/dashboard/page/menu-view';
import { queueId, renderQueue } from '../src/dashboard/page/queue-view';
import { foldRun } from '../src/dashboard/page/run-model';
import { renderRun, runControls } from '../src/dashboard/page/run-view';
import { renderSidebar } from '../src/dashboard/page/sidebar-view';
import { ticketId, ticketView } from '../src/dashboard/page/ticket-model';
import { renderTicket } from '../src/dashboard/page/ticket-view';
import { renderTimeline } from '../src/dashboard/page/timeline-view';
import { renderToasts } from '../src/dashboard/page/toast-view';
import { type InspectorTab, initialUi, type MenuState, type UiState } from '../src/dashboard/page/ui-state';
import { ticketStory } from '../src/dashboard/ticket-story';
import { resolveAdapters } from '../src/engine/adapters';
import { type AdapterConfig, readConfig } from '../src/engine/config';
import { costReport } from '../src/engine/cost';
import { recordingKeepAwake } from '../src/engine/keep-awake';
import { runWorkflow } from '../src/engine/runtime';
import { formatIssue } from '../src/engine/schemas';
import { readEvents } from '../src/events/consumers/ndjson';
import { terminalConsumer, type Verbosity } from '../src/events/consumers/terminal';
import type { QueueEvent, SailEvent } from '../src/events/types';
import {
  ADW_653_KEY,
  FAKE_2_ID,
  FAKE_3_ID,
  fake2Dir,
  fakeClonePorts,
  QUEUE_WORKFLOW,
  queueDirOf,
  seedAdw653,
  seedDense,
  seedFixtures,
  seedTicket,
  TICKET_KEY,
} from '../test/helpers/dashboard';
import { FAKE_4_ID } from '../test/helpers/review-fixture';
import { writeAdw653Fixture } from './adw-653-fixture';
import { writeDenseFixture } from './dense-fixture';
import { writeTicketFixture } from './ticket-fixture';

const root = join(import.meta.dir, '..');
const FIXTURE_SAIL = join(root, 'test', 'fixtures', 'repo', '.sail');
const RUNS = join(root, 'test', 'fixtures', 'runs');
const VIEWS = join(root, 'test', 'fixtures', 'terminal');
const DASHBOARD_VIEWS = join(root, 'test', 'fixtures', 'dashboard', 'views');
const DENSE_FIXTURE = join(root, 'test', 'fixtures', 'dashboard', 'dense');
const TICKET_FIXTURE = join(root, 'test', 'fixtures', 'dashboard', 'ticket');
const ADW_653_FIXTURE = join(root, 'test', 'fixtures', 'dashboard', 'adw-653');
/** Recordings: the scripted run's, and each real set's. A set carries the `.sail/` it was recorded on, when it has one. */
export const SESSIONS = join(root, 'test', 'fixtures', 'sessions');
/** The golden run directory a recorded set plays back to, one folder per set. */
export const PLAYBACK = join(root, 'test', 'fixtures', 'playback');
/** The scripted golden run, recorded: `bun run golden` rewrites it, and test/playback.test.ts plays it back. */
export const SCRIPTED_SET = 'fake-1';

/** A set recorded from a real session, which `bun run golden` plays back into `PLAYBACK/<name>/`. */
export interface RecordedSet {
  readonly name: string;
  /** `warn` for a set whose prompts may drift, since a real set can't be recorded again at $0. */
  readonly onPromptMismatch: 'fail' | 'warn';
}
export const RECORDED_SETS: readonly RecordedSet[] = [{ name: 'fake-1-claude-code', onPromptMismatch: 'warn' }];

/** The golden run's id: its ticket key, then the ULID of `START` and `RANDOM`. */
export const GOLDEN_RUN_ID = 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N';
export const VERBOSITIES: readonly Verbosity[] = ['quiet', 'normal', 'verbose', 'trace'];

/** The clock's first reading, and how far each reading is after the last. */
const START = Date.parse('2026-09-25T09:00:00.000Z');
const STEP_MS = 100;
/** The run id's random part. */
const RANDOM = [69, 201, 163, 108, 93, 196, 139, 62, 52, 117];

/** The one commit of the repository the run works in: `open` pushes it, so its sha is in the run directory. */
const COMMIT = {
  GIT_AUTHOR_NAME: 'sail fixture',
  GIT_AUTHOR_EMAIL: 'fixture@sail.invalid',
  GIT_AUTHOR_DATE: '2026-09-25T08:00:00Z',
  GIT_COMMITTER_NAME: 'sail fixture',
  GIT_COMMITTER_EMAIL: 'fixture@sail.invalid',
  GIT_COMMITTER_DATE: '2026-09-25T08:00:00Z',
};
const README = '# greet\n\nThe repository the fixture run works in.\n';

/** Runs git in `cwd` with no config of the machine, and throws with its stderr when it fails. */
function git(cwd: string, home: string, ...args: string[]): void {
  const env = {
    PATH: process.env.PATH ?? '',
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    GIT_CONFIG_NOSYSTEM: '1',
    ...COMMIT,
  };
  const result = Bun.spawnSync(['git', ...args], { cwd, env });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(' ')} exited ${result.exitCode}: ${result.stderr}`);
}

/** Every file under `dir`, relative to it, sorted. */
export function filesIn(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}

export interface GoldenOptions {
  /** A directory to record the run's agent sessions into, with `journal.txt`: the run's harness is wrapped. */
  readonly record?: string;
  /** The `.sail/` copied into the temporary repository: the fixture's when left out. */
  readonly sailDir?: string;
  /** Replaces the config's harness for this run, in memory only: `playback` plays a recording back. */
  readonly harness?: AdapterConfig;
}

/**
 * Runs the fixture repository's `ticket-to-pr` on `FAKE-1`, in a temporary repository of its own, and leaves the run
 * directory in `outDir` as ordinary, writable files. It throws when the run doesn't complete under the golden run's
 * id. With no options it is the scripted golden run: `record` records its sessions, and `sailDir` and `harness` let a
 * recorded set play back on the `.sail/` it was recorded on.
 */
export async function generateGoldenRun(outDir: string, options: GoldenOptions = {}): Promise<void> {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'sail-golden-')));
  try {
    const repo = join(temp, 'repo');
    const home = join(temp, 'home');
    mkdirSync(repo);
    mkdirSync(home);
    git(repo, home, 'init', '--quiet', '-b', 'main');
    writeFileSync(join(repo, 'README.md'), README);
    git(repo, home, 'add', 'README.md');
    git(repo, home, 'commit', '--quiet', '-m', 'initial');
    const sailDir = join(repo, '.sail');
    cpSync(options.sailDir ?? FIXTURE_SAIL, sailDir, { recursive: true });

    // One clock for the run and the fakes: each reading is 100 ms after the last, whoever reads.
    let readings = 0;
    const clock = (): Date => new Date(START + readings++ * STEP_MS);
    const read = readConfig(sailDir);
    if ('issues' in read) throw new Error(`the fixture's project.yaml: ${read.issues.map(formatIssue).join('; ')}`);
    const config =
      options.harness === undefined ? read : { ...read, adapters: { ...read.adapters, harness: options.harness } };
    const resolved = await resolveAdapters({ sailDir, config, builtins: BUILTINS, env: process.env, now: clock });
    if ('issues' in resolved) throw new Error(`the fixture's adapters: ${resolved.issues.map(formatIssue).join('; ')}`);
    const adapters =
      options.record === undefined
        ? resolved
        : {
            ...resolved,
            ports: {
              ...resolved.ports,
              harness: recordingHarness(resolved.ports.harness, {
                dir: options.record,
                secrets: [],
                roots: { $RUNS: join(repo, '.sail-runs'), $REPO: repo, $HOME: home, $TMPDIR: tmpdir() },
              }),
            },
          };
    const end = await runWorkflow({
      cwd: repo,
      workflow: 'ticket-to-pr',
      ticket: 'FAKE-1',
      adapters,
      clock,
      keepAwake: recordingKeepAwake().keepAwake,
      random: (bytes) => {
        bytes.set(RANDOM);
        return bytes;
      },
    });
    if ('refused' in end) throw new Error(`the fixture's run was refused: ${end.refused}`);
    if (end.status !== 'completed' || end.runId !== GOLDEN_RUN_ID) {
      throw new Error(`the fixture's run ${end.runId} ended ${end.status}: ${end.message ?? 'under another id'}`);
    }

    if (options.record !== undefined) writeJournalKeys(options.record, end.dir);
    rmSync(outDir, { recursive: true, force: true });
    cpSync(end.dir, outDir, { recursive: true });
    // run.json is read-only where the run wrote it. A fixture is data: a test copies it and rewrites the copy.
    for (const file of filesIn(outDir)) chmodSync(join(outDir, file), 0o644);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** Plays the recorded set `name` back into `outDir`: on the `.sail/` it carries, or the fixture's when it has none. */
export async function playBack(set: RecordedSet | { name: string; onPromptMismatch: 'fail' }, outDir: string) {
  const dir = join(SESSIONS, set.name);
  const sail = join(dir, '.sail');
  await generateGoldenRun(outDir, {
    ...(existsSync(sail) ? { sailDir: sail } : {}),
    harness: { use: 'fake', playback: dir, onPromptMismatch: set.onPromptMismatch },
  });
}

/** Makes every file under `dir` an ordinary, writable one: a recording is data that a test copies and rewrites. */
function writable(dir: string): string[] {
  const files = filesIn(dir);
  for (const file of files) chmodSync(join(dir, file), 0o644);
  return files;
}

/**
 * What `events` print at `verbosity`, in plain mode. A view shows the tail of a failed script's log, which it reads
 * from the run directory under `runsDir`: the committed golden run's unless given.
 */
export function renderView(events: readonly SailEvent[], verbosity: Verbosity, runsDir: string = RUNS): string {
  let out = '';
  const terminal = terminalConsumer({
    verbosity,
    write: (text) => {
      out += text;
    },
    runsDir,
    shownRunsDir: '.sail-runs',
  });
  for (const event of events) terminal.onEvent(event);
  return out;
}

/** The time the dashboard's views are rendered at, and the clock offset their times are shown at. */
export const VIEWS_NOW = Date.parse('2026-10-01T12:00:00.000Z');
const VIEWS_TZ = 0;

/**
 * Renders every view of the dashboard's recorded fixtures into `outDir`, as fragments, and gives the files written. The
 * machine is seeded afresh, and nothing absolute of it is ever rendered, so the views are the same on every machine.
 */
/**
 * The dense fixture's six views: the sidebar and the Active, History and Queues lists of five repositories and 44 runs,
 * and the command menu for a title query and a key query.
 * An unreadable run's problem names the machine's temp folder, which is shown as `<machine>`.
 */
function renderDenseViews(): Record<string, SafeHtml> {
  const machine = seedDense();
  try {
    const denseIndex = index(machine.registryDir);
    const repos = listRepos(denseIndex, VIEWS_NOW).map((repo) => ({
      ...repo,
      runs: repo.runs.map((run) =>
        run.problem === undefined ? run : { ...run, problem: run.problem.replaceAll(machine.root, '<machine>') },
      ),
    }));
    const ui: UiState = { ...initialUi(VIEWS_TZ) };
    // The full command menu with no subject, over the dense index, for a typed query.
    const menuView = (query: string) => {
      const state: MenuState = { mode: 'full', query, at: 0, steps: [] };
      return renderMenu(state, menuRows(state, { index: denseIndex }, denseIndex, VIEWS_NOW));
    };
    return {
      'dense-sidebar.html': renderSidebar(repos, viewCounts(repos, undefined, attention(denseIndex)), ui),
      'dense-active.html': renderList('active', repos, ui, VIEWS_NOW),
      'dense-history.html': renderList('history', repos, ui, VIEWS_NOW),
      'dense-queues.html': renderList('queues', repos, ui, VIEWS_NOW),
      'dense-menu-title.html': menuView('retry'),
      'dense-menu-key.html': menuView('fake-2004'),
    };
  } finally {
    machine.remove();
  }
}

/** The ticket fixture's ticket view: the four runs of one ticket, its totals and where it stands. */
function renderTicketViews(): Record<string, SafeHtml> {
  const machine = seedTicket();
  try {
    const repos = listRepos(index(machine.registryDir), VIEWS_NOW);
    const view = ticketView(repos, ticketId('ticket', TICKET_KEY));
    const entry = findRepo(machine.registryDir, 'ticket');
    if (view === undefined || entry === undefined) throw new Error('the ticket fixture lists no ticket view');
    const story = ticketStory(entry, TICKET_KEY);
    return {
      'ticket.html': renderTicket(view, { ...initialUi(VIEWS_TZ) }, VIEWS_NOW, {
        id: ticketId('ticket', TICKET_KEY),
        state: 'loaded',
        story,
      }),
      ...renderAdw653View(),
    };
  } finally {
    machine.remove();
  }
}

/** The ADW-653 fixture's ticket view: its three runs, each with its story line, and no questions. */
function renderAdw653View(): Record<string, SafeHtml> {
  const machine = seedAdw653();
  try {
    const repos = listRepos(index(machine.registryDir), VIEWS_NOW);
    const view = ticketView(repos, ticketId('sail', ADW_653_KEY));
    const entry = findRepo(machine.registryDir, 'sail');
    if (view === undefined || entry === undefined) throw new Error('the ADW-653 fixture lists no ticket view');
    const story = ticketStory(entry, ADW_653_KEY);
    return {
      'ticket-adw-653.html': renderTicket(view, { ...initialUi(VIEWS_TZ) }, VIEWS_NOW, {
        id: ticketId('sail', ADW_653_KEY),
        state: 'loaded',
        story,
      }),
    };
  } finally {
    machine.remove();
  }
}

export async function renderDashboardViews(outDir: string): Promise<string[]> {
  const machine = seedFixtures();
  try {
    const repos = index(machine.registryDir);
    const ui = (fields: Partial<UiState> = {}): UiState => ({ ...initialUi(VIEWS_TZ), ...fields });
    const runDirs: Record<string, [repo: string, dir: string]> = {
      golden: ['alpha', machine.alpha.runDir],
      'fake-2': ['alpha', fake2Dir(machine)],
      'fake-3': ['beta', machine.beta.runDir],
      review: ['beta', join(machine.beta.clone, '.sail-runs', FAKE_4_ID)],
    };
    const runIdOf = { golden: GOLDEN_RUN_ID, 'fake-2': FAKE_2_ID, 'fake-3': FAKE_3_ID, review: FAKE_4_ID };
    const summaryOf = (repo: string, runId: string) =>
      repos.find((entry) => entry.name === repo)?.runs.find((run) => run.runId === runId)?.summary;
    const views: Record<string, SafeHtml> = {};
    const selected = ui({ repo: 'alpha', runId: GOLDEN_RUN_ID });
    const listed = listRepos(repos, VIEWS_NOW);
    views['sidebar.html'] = renderSidebar(listed, viewCounts(listed, undefined, attention(repos)), selected);
    views['list-inbox.html'] = renderList('inbox', listed, selected, VIEWS_NOW, undefined, attention(repos));
    views['list-active.html'] = renderList('active', listed, selected, VIEWS_NOW);
    views['list-history.html'] = renderList('history', listed, selected, VIEWS_NOW);
    const firstRun = shownGroups('history', listed, { listFilter: '', tz: VIEWS_TZ }, VIEWS_NOW)[0]?.rows[0];
    views['list-history-selected.html'] = renderList(
      'history',
      listed,
      { ...selected, listSelected: firstRun === undefined ? [] : [firstRun.id] },
      VIEWS_NOW,
    );
    views['list-queues.html'] = renderList('queues', listed, selected, VIEWS_NOW);
    views['list-cost.html'] = renderList('cost', listed, selected, VIEWS_NOW);
    // The alpha clone's report as `sail cost` would print it for it, and a report with no run.
    const alphaReport = costReport(machine.alpha.sailDir, {});
    const costUi = ui({ cost: 'alpha', view: 'cost' });
    views['cost.html'] = renderCost(
      'alpha',
      { repo: 'alpha', since: 'all', state: 'loaded', report: alphaReport },
      costUi,
    );
    views['cost-empty.html'] = renderCost(
      'alpha',
      { repo: 'alpha', since: '30d', state: 'loaded', report: costReport(machine.alpha.sailDir, { workflow: 'none' }) },
      costUi,
    );
    for (const view of LIST_VIEWS)
      views[`empty-${view}.html`] = renderEmpty(
        view,
        groupsOf(view, listed, undefined, { now: VIEWS_NOW, tz: VIEWS_TZ }, attention(repos)),
      );
    views['empty-active-none.html'] = renderEmpty(
      'active',
      groupsOf('active', [], undefined, { now: VIEWS_NOW, tz: VIEWS_TZ }),
    );
    const unreadable = repos.map((repo) =>
      repo.name === 'beta'
        ? {
            ...repo,
            queues: [
              ...repo.queues,
              {
                workflow: 'nightly',
                problem: 'queue.json is not a queue: /version Invalid input',
                watch: {
                  state: 'watcher not running' as const,
                  why: "no watcher is running for 'beta': sail watch nightly first",
                },
              },
            ],
            // The server offers a watch on a workflow it has a queue view for, unreadable or not.
            ...(repo.offers === undefined
              ? {}
              : {
                  offers: {
                    ...repo.offers,
                    workflows: { ...repo.offers.workflows, nightly: { watch: { enabled: true } } },
                  },
                }),
          }
        : repo,
    );
    views['list-queues-problem.html'] = renderList('queues', listRepos(unreadable, VIEWS_NOW), selected, VIEWS_NOW);
    // A watched queue that is paused and held, with its poll and unwatch offered: the row at its fullest.
    const held = repos.map((repo) =>
      repo.name === 'beta'
        ? {
            ...repo,
            watching: { pid: 1, workflows: [QUEUE_WORKFLOW] },
            queues: repo.queues.map((view) =>
              view.workflow === QUEUE_WORKFLOW && view.queue !== undefined && view.offers !== undefined
                ? {
                    ...view,
                    watch: { state: 'watched' as const },
                    offers: { ...view.offers, poll: { enabled: true } },
                    queue: {
                      ...view.queue,
                      polling: {
                        ...view.queue.polling,
                        paused: {
                          port: 'ticketSource' as const,
                          adapter: 'fake',
                          message: 'the provider did not answer',
                          at: '2026-09-24T11:05:00.000Z',
                        },
                      },
                      held: {
                        until: '2026-09-24T12:00:00.000Z',
                        runId: FAKE_3_ID,
                        reason: 'usage limit',
                        at: '2026-09-24T11:05:00.000Z',
                      },
                    },
                  }
                : view,
            ),
            ...(repo.offers === undefined
              ? {}
              : {
                  offers: {
                    ...repo.offers,
                    workflows: { ...repo.offers.workflows, [QUEUE_WORKFLOW]: { unwatch: { enabled: true } } },
                  },
                }),
          }
        : repo,
    );
    views['list-queues-held.html'] = renderList('queues', listRepos(held, VIEWS_NOW), selected, VIEWS_NOW);
    const queueEvents = readEvents(queueDirOf(machine)) as unknown as QueueEvent[];
    const stream = { recent: queueEvents.slice(-20), polls: pollKind(queueEvents) };
    const queue = queueId('beta', QUEUE_WORKFLOW);
    const panel = queuePanels(repos).find((each) => queueId(each.repo, each.workflow) === queue);
    if (panel === undefined) throw new Error(`beta has no ${QUEUE_WORKFLOW} queue`);
    // The queue view's header carries its poll and its workflow's Watch or Unwatch, from the repository's offers: the
    // watched variant is the one the server gives while the workflow's watcher runs.
    views['queue.html'] = renderQueue(panel, stream, { ...selected, queue }, VIEWS_NOW);
    const on = { enabled: true };
    views['queue-watched.html'] = renderQueue(
      {
        ...panel,
        watch: { state: 'watched' },
        ...(panel.offers === undefined ? {} : { offers: { ...panel.offers, poll: on } }),
        repoOffers: { watch: on, unwatch: on, workflows: { [panel.workflow]: { unwatch: on } } },
      },
      stream,
      { ...selected, queue },
      VIEWS_NOW,
    );
    // A right-click on a waiting queue item: its offered actions alone, at the pointer.
    const itemMenu: MenuState = {
      mode: 'context',
      subject: { kind: 'item', repo: 'beta', workflow: QUEUE_WORKFLOW, item: 'ticket:FAKE-5' },
      query: '',
      at: 0,
      steps: [],
      point: { x: 240, y: 120 },
    };
    views['menu-item.html'] = renderMenu(itemMenu, menuRows(itemMenu, { index: repos }, repos, VIEWS_NOW));
    for (const [name, [repo, dir]] of Object.entries(runDirs)) {
      const runId = runIdOf[name as keyof typeof runIdOf];
      const model = foldRun(readEvents(dir));
      const entry = findRepo(machine.registryDir, repo);
      // An empty leases directory of its own, so no lease of this machine disables a run's actions, and ports that find
      // neither branch of a run, since the fixture clones are no git repositories.
      const leasesDir = join(machine.root, 'leases');
      const offers =
        entry === undefined
          ? undefined
          : await runActions(entry, runId, { leasesDir, ports: fakeClonePorts(leasesDir) });
      const ofTicket = repos.find((each) => each.name === repo)?.runs.find((run) => run.runId === runId)?.ofTicket;
      views[`run-${name}.html`] = renderRun(
        model,
        summaryOf(repo, runId),
        ui({ repo, runId }),
        VIEWS_NOW,
        offers,
        undefined,
        ofTicket,
      );
      // The review run, a `run.all` of six calls, in the timeline lens.
      if (name === 'review') {
        views['run-review-timeline.html'] = renderRun(
          model,
          summaryOf(repo, runId),
          ui({ repo, runId, lens: 'timeline' }),
          VIEWS_NOW,
          offers,
          undefined,
          ofTicket,
        );
      }
      // The golden run's flow lens: its hand-offs as chips under each call.
      if (name === 'golden') {
        // Each call's output as the page reads it from its result.json, which draws the commits chips.
        const callOutputs: Record<string, Loaded<unknown>> = {};
        for (const card of model.cards) {
          if (card.resultPath === undefined || card.state !== 'settled') continue;
          const output = (JSON.parse(readFileSync(join(dir, card.resultPath), 'utf8')) as { output?: unknown }).output;
          callOutputs[card.key] = { state: 'loaded', value: output };
        }
        views['run-golden-flow.html'] = renderRun(
          model,
          summaryOf(repo, runId),
          ui({ repo, runId, lens: 'flow' }),
          VIEWS_NOW,
          offers,
          undefined,
          ofTicket,
          callOutputs,
        );
      }
      // What a run offers shows in the list, under its row, once its ⋯ is opened.
      if (offers !== undefined && runControls(offers, ui()) !== undefined) {
        const open = ui({ repo, runId, runMenu: { runId, at: 'row' } });
        const status = listed.find((each) => each.name === repo)?.runs.find((each) => each.runId === runId)?.status;
        const view = status === 'failed' || status === 'completed' ? 'history' : 'active';
        views[`list-menu-${name}.html`] = renderList(view, listed, open, VIEWS_NOW, offers);
      }
      // The dialog a clean of the failed run opens, built from its offers by the registry's own lines.
      if (name === 'fake-2' && offers?.clean !== undefined) {
        const subject = { kind: 'run', repo, runId } as const;
        // The archive is where this machine would put the run directory, on today's date: the golden names a fixed one.
        const archive = `~/.sail/failed-runs/2026-11-01/${runId}`;
        const run = { ...offers, clean: { ...offers.clean, archive } };
        const view = actionOf('clean-run')?.dialog?.(subject, {}, { run, index: [] });
        if (view === undefined) throw new Error('clean-run has no dialog');
        views['dialog-clean.html'] = renderDialog(view);
        // The dialog of a clean over a selection: the failed run goes, one a queue item names and a completed one skip.
        const several = actionOf('clean-run')?.several?.dialog(
          [
            { subject, offers: { clean: { ...offers.clean, archive } } },
            {
              subject: { kind: 'run', repo: 'beta', runId: FAKE_3_ID },
              offers: {
                clean: {
                  enabled: false,
                  removes: [],
                  why: `queue item ticket:FAKE-3 names run ${FAKE_3_ID}: requeue or drop it first`,
                },
              },
            },
            {
              subject: { kind: 'run', repo: 'alpha', runId: GOLDEN_RUN_ID },
              offers: { why: `run ${GOLDEN_RUN_ID} completed: there is nothing to start again` },
            },
          ],
          { index: [] },
        );
        if (several === undefined) throw new Error('clean-run has no several form');
        views['dialog-clean-several.html'] = renderDialog(several);
        // The dialog of a clean of every failed run: the fixture's failed runs of every repository, in one list.
        const everyFailed = actionOf('clean-failed')?.dialog?.({ kind: 'none' }, {}, { index: repos });
        if (everyFailed === undefined) throw new Error('clean-failed has no dialog');
        views['dialog-clean-failed.html'] = renderDialog(everyFailed);
      }
      // The command menu of the failed run: its subject line and its offered actions, then the general ones.
      if (name === 'fake-2' && offers !== undefined) {
        const state: MenuState = { mode: 'full', subject: { kind: 'run', repo, runId }, query: '', at: 0, steps: [] };
        views['menu-fake-2.html'] = renderMenu(state, menuRows(state, { run: offers, index: repos }, repos, VIEWS_NOW));
      }
      // The dialog a restart of the failed run opens: the stage is asked in it, at the offer's choice.
      if (name === 'fake-2' && offers?.restart !== undefined) {
        const subject = { kind: 'run', repo, runId } as const;
        const restart = actionOf('restart-run');
        const source = { run: offers, index: [] };
        const view = restart?.dialog?.(subject, {}, source);
        if (restart === undefined || view === undefined) throw new Error('restart-run has no dialog');
        const fields = restart.params(subject, source);
        views['dialog-restart.html'] = renderDialog(view, {
          fields,
          values: Object.fromEntries(
            fields.flatMap((param) =>
              param.type === 'choice' && param.initial !== undefined ? [[param.name, param.initial]] : [],
            ),
          ),
        });
      }
      // The dialog a suspend and hold opens. It reads no offer, so the run's own id will do.
      if (name === 'fake-3') {
        const view = actionOf('suspend-run')?.dialog?.({ kind: 'run', repo, runId }, {}, { run: {}, index: [] });
        if (view === undefined) throw new Error('suspend-run has no dialog');
        views['dialog-suspend.html'] = renderDialog(view);
      }
    }
    // One toast of each kind: a success, one with an Undo, and a refusal.
    views['toasts.html'] = renderToasts([
      { id: 1, kind: 'ok', head: `clean ${FAKE_2_ID}`, text: `cleaned ${FAKE_2_ID}` },
      { id: 2, kind: 'ok', head: 'all clear', text: '4 hidden', undo: true },
      {
        id: 3,
        kind: 'bad',
        head: `poll beta / ${QUEUE_WORKFLOW}`,
        text: "no watcher is running for 'beta': sail watch ticket-to-pr first",
      },
    ]);
    const inspectors: [name: string, run: keyof typeof runDirs, key: string, tab: InspectorTab][] = [
      ['inspector-fake-2-implement-1-permissions.html', 'fake-2', 'implement#1', 'permissions'],
      ['inspector-golden-implement-2-overview.html', 'golden', 'implement#2', 'overview'],
      ['inspector-golden-implement-2-files.html', 'golden', 'implement#2', 'files'],
      ['inspector-golden-tests-1-log.html', 'golden', 'tests#1', 'log'],
      ['inspector-golden-publish-1-log.html', 'golden', 'publish#1', 'log'],
    ];
    for (const [file, run, key, tab] of inspectors) {
      const [repo, dir] = runDirs[run] ?? ['', ''];
      const model = foldRun(readEvents(dir));
      const card = model.cards.find((entry) => entry.key === key);
      const resultPath = card?.resultPath ?? '';
      const result = JSON.parse(readFileSync(join(dir, resultPath), 'utf8')) as unknown;
      const stepEnd = readEvents(dir).findLast((event) => event.type === 'step:end' && event.key.startsWith(`${key}/`));
      const logDir =
        card?.kind === 'stage' && stepEnd?.type === 'step:end' ? dirname(stepEnd.resultPath) : dirname(resultPath);
      const log = readFileSync(
        join(dir, logDir, card?.kind === 'script' || card?.kind === 'stage' ? 'stdout.log' : 'session.log'),
        'utf8',
      );
      const runId = runIdOf[run as keyof typeof runIdOf];
      views[file] = renderInspector(
        card,
        model.roster,
        { state: 'loaded', value: result },
        { state: 'loaded', value: log },
        ui({ repo, runId, key, tab }),
      );
    }
    // Timelines: the golden run's steps and script, and a recorded Claude Code session's tool calls, its first three
    // opened.
    const timelines: [name: string, dir: string, key: string][] = [
      ['timeline-golden-publish-1.html', machine.alpha.runDir, 'publish#1'],
      ['timeline-claude-code-implement-1.html', join(PLAYBACK, 'fake-1-claude-code'), 'implement#1'],
    ];
    for (const [file, dir, key] of timelines) {
      const card = foldRun(readEvents(dir)).cards.find((entry) => entry.key === key);
      if (card === undefined) throw new Error(`${dir} has no call ${key}`);
      const opened = card.timeline.flatMap((entry) => (entry.kind === 'tool' ? [entry.callId] : [])).slice(0, 3);
      views[file] = renderTimeline(card, ui({ key, timeline: true, opened }), VIEWS_NOW);
    }
    Object.assign(views, renderDenseViews(), renderTicketViews());
    mkdirSync(outDir, { recursive: true });
    return Object.entries(views).map(([file, view]) => {
      writeFileSync(join(outDir, file), `${view.value}\n`);
      return file;
    });
  } finally {
    machine.remove();
  }
}

if (import.meta.main) {
  const dir = join(RUNS, GOLDEN_RUN_ID);
  await generateGoldenRun(dir);
  for (const file of filesIn(dir)) console.log(relative(root, join(dir, file)));
  const events = readEvents(dir);
  for (const verbosity of VERBOSITIES) {
    const view = join(VIEWS, `${verbosity}.txt`);
    writeFileSync(view, renderView(events, verbosity));
    console.log(relative(root, view));
  }
  // The scripted golden run, recorded, replaces its set; then every real set plays back to its own golden.
  const scratch = mkdtempSync(join(tmpdir(), 'sail-golden-record-'));
  try {
    await generateGoldenRun(join(scratch, 'run'), { record: join(scratch, 'rec') });
    const scripted = join(SESSIONS, SCRIPTED_SET);
    rmSync(scripted, { recursive: true, force: true });
    cpSync(join(scratch, 'rec'), scripted, { recursive: true });
    for (const file of writable(scripted)) console.log(relative(root, join(scripted, file)));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  for (const set of RECORDED_SETS) {
    const played = join(PLAYBACK, set.name);
    await playBack(set, played);
    for (const file of filesIn(played)) console.log(relative(root, join(played, file)));
  }
  // The dense fixture first, since its views are drawn from it; then, last, since a timeline is drawn from a played-back run.
  rmSync(DENSE_FIXTURE, { recursive: true, force: true });
  for (const file of writeDenseFixture(DENSE_FIXTURE)) console.log(relative(root, join(DENSE_FIXTURE, file)));
  rmSync(TICKET_FIXTURE, { recursive: true, force: true });
  for (const file of writeTicketFixture(TICKET_FIXTURE)) console.log(relative(root, join(TICKET_FIXTURE, file)));
  rmSync(ADW_653_FIXTURE, { recursive: true, force: true });
  for (const file of writeAdw653Fixture(ADW_653_FIXTURE)) console.log(relative(root, join(ADW_653_FIXTURE, file)));
  rmSync(DASHBOARD_VIEWS, { recursive: true, force: true });
  for (const file of await renderDashboardViews(DASHBOARD_VIEWS))
    console.log(relative(root, join(DASHBOARD_VIEWS, file)));
}
