// The run flow lens's model (ADW-675): a run model becomes columns of calls by phase, each call a node with chips for
// what it consumed and produced, and the stop node of a run that did not complete. It is pure, so the view and its tests
// read the same values; `run-flow-view.ts` draws them. Everything is read from the cards the fold keeps, which come from
// events alone: `consumed` from a start and its `input:materialised`, files from `file:produced`. The one thing no event
// carries, a call's commits, comes from the outputs the page read from `result.json` and passes as `outputs`.
//
// A hand-off is found by the call directory of a `from` (`01-spec/call-1`): the producer is the card whose result or
// file lives there. A call's input whose producer is the call itself is a step-to-step hand-off inside one stage, and is
// not drawn, and so is one from a directory no card holds yet whose name is the call's own, as while it runs.
import type { RunModel, StageCard } from './run-model';

export interface FlowChip {
  dir: 'in' | 'out';
  label: string;
  /** For an `in` chip: the producer's key, `workflow`, or the raw `from`. */
  origin?: string;
  /** For an `out` chip: the keys of the calls that read it, in card order. */
  readers?: string[];
  /** The run file behind the chip, which the drawer opens. */
  open?: { name: string; path: string };
}

export interface FlowNode {
  key: string;
  kind: StageCard['kind'];
  state: StageCard['state'];
  outcome?: string;
  /** The index of the call in `model.cards`. */
  place: number;
  consumed: FlowChip[];
  produced: FlowChip[];
  stop?: { reason: string; tone: 'err' | 'warn' };
}

export interface FlowColumn {
  heading?: string;
  nodes: FlowNode[];
}

export interface RunFlow {
  columns: FlowColumn[];
}

const CALL_DIR = /^(.+?\/call-\d+)(?=\/|$)/;

/** The call directory a run-relative path lies in, as `01-spec/call-1`, or undefined for a value that is no run path. */
export function callDirOf(from: string): string | undefined {
  return CALL_DIR.exec(from)?.[1];
}

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const pathOf = (from: string) => from.split('#')[0] ?? from;
const isOutFile = (from: string) => !from.includes('#') && from.includes('/out/');
const isResultPointer = (from: string) => pathOf(from).endsWith('/result.json');

/** The call directories a card's result and files lie in. */
function dirsOf(card: StageCard): Set<string> {
  const dirs = new Set<string>();
  const result = card.resultPath === undefined ? undefined : callDirOf(card.resultPath);
  if (result !== undefined) dirs.add(result);
  for (const file of card.files) {
    const dir = file.path === undefined ? undefined : callDirOf(file.path);
    if (dir !== undefined) dirs.add(dir);
  }
  return dirs;
}

/** The field of an output a pointer names: `#/output/title` is `title`, `#/output` the whole `output`. */
function fieldOf(from: string): string {
  const pointer = from.split('#')[1] ?? '';
  const field = pointer.replace(/^\/output\/?/, '');
  return field === '' ? 'output' : field;
}

/** Whether a call directory is the card's own by its name, `NN-<stage>/call-<call>`, as a running call's is before any
 * result or file tells its directory. */
function namesCard(dir: string, card: StageCard): boolean {
  const slash = dir.indexOf('/');
  return (
    dir.slice(slash) === `/call-${card.call}` &&
    /^\d+-/.test(dir) &&
    dir.slice(dir.indexOf('-') + 1, slash) === card.stage
  );
}

const unique = <T>(items: T[]) => [...new Set(items)];

/** The stop node's key: the last call in error, else the last call. */
function stopKey(model: RunModel): string | undefined {
  const errored = model.cards.findLast((card) => card.outcome === 'error');
  return (errored ?? model.cards.at(-1))?.key;
}

const SHA = /^[0-9a-f]{7,40}$/i;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The commit shas a call's output holds: string `tasks[].commit`, string `commits[]` items and `commits[].sha`, only
 * those that look like a sha, once each in order. */
export function commitsOf(output: unknown): string[] {
  if (!isRecord(output)) return [];
  const found: unknown[] = [];
  if (Array.isArray(output.tasks)) for (const task of output.tasks) if (isRecord(task)) found.push(task.commit);
  if (Array.isArray(output.commits))
    for (const commit of output.commits) found.push(isRecord(commit) ? commit.sha : commit);
  return unique(found.filter((value): value is string => typeof value === 'string' && SHA.test(value)));
}

/** `commits a b c +N`: the first three shas, 7 characters each, and how many more there are. */
export function commitsLabel(shas: string[]): string {
  const shown = shas.slice(0, 3).map((sha) => sha.slice(0, 7));
  const more = shas.length > 3 ? [`+${shas.length - 3}`] : [];
  return ['commits', ...shown, ...more].join(' ');
}

export function flowOf(model: RunModel, outputs: Record<string, unknown> = {}): RunFlow {
  const dirs = model.cards.map(dirsOf);
  const producerOf = (dir: string): StageCard | undefined => model.cards[dirs.findIndex((each) => each.has(dir))];

  const stopping =
    model.end !== undefined && model.end.status !== 'completed' && model.end.stopReason !== undefined
      ? {
          reason: model.end.stopReason,
          tone: model.end.status === 'failed' ? ('err' as const) : ('warn' as const),
          key: stopKey(model),
        }
      : undefined;

  const nodes = model.cards.map((card, place): FlowNode => {
    const consumed: FlowChip[] = [];
    for (const input of card.consumed) {
      const dir = callDirOf(input.from);
      if (dir === undefined) {
        consumed.push({ dir: 'in', label: input.binding, origin: input.from });
        continue;
      }
      const producer = producerOf(dir);
      if (producer === card || (producer === undefined && namesCard(dir, card))) continue;
      const chip: FlowChip = {
        dir: 'in',
        label: isOutFile(input.from) ? baseName(input.from) : input.binding,
        origin: producer?.key ?? dir,
      };
      if (isOutFile(input.from) || isResultPointer(input.from)) {
        const path = pathOf(input.from);
        chip.open = { name: baseName(path), path };
      }
      consumed.push(chip);
    }

    // What others read from this call, by the directory of its files and result.
    const readers = (match: (from: string) => boolean) =>
      model.cards
        .filter((other) => other !== card && other.consumed.some((input) => match(input.from)))
        .map((other) => other.key);
    const produced: FlowChip[] = [];
    for (const file of card.files) {
      const chip: FlowChip = { dir: 'out', label: file.name, readers: readers((from) => from === file.path) };
      if (file.path !== undefined) chip.open = { name: file.name, path: file.path };
      produced.push(chip);
    }
    const mine = dirs[place] ?? new Set<string>();
    const others = model.cards.flatMap((other) => (other === card ? [] : other.consumed.map((input) => input.from)));
    for (const from of unique(others)) {
      const dir = callDirOf(from);
      if (dir === undefined || !mine.has(dir)) continue;
      if (isOutFile(from)) {
        if (produced.some((chip) => chip.open?.path === from)) continue;
        produced.push({
          dir: 'out',
          label: baseName(from),
          readers: readers((each) => each === from),
          open: { name: baseName(from), path: from },
        });
      } else if (isResultPointer(from)) {
        const label = fieldOf(from);
        const path = pathOf(from);
        if (produced.some((chip) => chip.label === label && chip.open?.path === path)) continue;
        produced.push({
          dir: 'out',
          label,
          readers: readers((each) => pathOf(each) === path && fieldOf(each) === label),
          open: { name: baseName(path), path },
        });
      }
    }

    const shas = card.resultPath === undefined ? [] : commitsOf(outputs[card.key]);
    if (card.resultPath !== undefined && shas.length > 0) {
      const label = commitsLabel(shas);
      const chip = produced.find(
        (each) => each.label === 'commits' && each.open?.path === pathOf(card.resultPath ?? ''),
      );
      if (chip !== undefined) chip.label = label;
      else produced.push({ dir: 'out', label, readers: [], open: { name: 'result.json', path: card.resultPath } });
    }

    const node: FlowNode = { key: card.key, kind: card.kind, state: card.state, place, consumed, produced };
    if (card.outcome !== undefined) node.outcome = card.outcome;
    if (stopping !== undefined && stopping.key === card.key)
      node.stop = { reason: stopping.reason, tone: stopping.tone };
    return node;
  });

  const columns: FlowColumn[] = [];
  let current: string | undefined;
  nodes.forEach((node, place) => {
    const card = model.cards[place] as StageCard;
    const { iteration } = card;
    const within = iteration === undefined ? '' : `${iteration.loop}#${iteration.iteration}`;
    const group = card.group === undefined ? undefined : model.groups[card.group];
    const id = group === undefined ? within : `${within}/all#${card.group}`;
    if (id === '' || id !== current || columns.length === 0) {
      current = id;
      const loop =
        iteration === undefined ? '' : `${iteration.loop} loop · iteration ${iteration.iteration} of ${iteration.max}`;
      const all = group === undefined ? '' : `run.all · ${group.keys.length} in parallel`;
      const heading = [loop, all].filter((part) => part !== '').join(' · ');
      columns.push(heading === '' ? { nodes: [] } : { heading, nodes: [] });
    }
    columns[columns.length - 1]?.nodes.push(node);
  });
  return { columns };
}
