// lineDiff(): a line diff of two texts for the drawer. The common first and last lines are trimmed, then a longest
// common subsequence of what is left decides which lines are added and which deleted. A middle whose table would pass
// `MAX_CELLS` gives no diff, so a large pair of files can't stall the page.

export type DiffLine = { op: 'add' | 'del' | 'ctx'; line: string };

/** The most cells of the LCS table: 4,000,000, which is 2,000 lines against 2,000. */
export const MAX_CELLS = 4_000_000;

/** `a` against `b` as lines in order, or undefined when the lines between their common ends are too many to compare. */
export function lineDiff(a: string, b: string): DiffLine[] | undefined {
  const left = a.split('\n');
  const right = b.split('\n');
  let start = 0;
  while (start < left.length && start < right.length && left[start] === right[start]) start++;
  let end = 0;
  while (
    end < left.length - start &&
    end < right.length - start &&
    left[left.length - 1 - end] === right[right.length - 1 - end]
  )
    end++;
  const from = left.slice(start, left.length - end);
  const to = right.slice(start, right.length - end);
  if ((from.length + 1) * (to.length + 1) > MAX_CELLS) return undefined;
  // table[i * width + j]: the length of the longest common subsequence of from[i..] and to[j..].
  const width = to.length + 1;
  const table = new Uint32Array((from.length + 1) * width);
  const at = (i: number, j: number) => table[i * width + j] ?? 0;
  for (let i = from.length - 1; i >= 0; i--) {
    for (let j = to.length - 1; j >= 0; j--) {
      table[i * width + j] = from[i] === to[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const out: DiffLine[] = left.slice(0, start).map((line) => ({ op: 'ctx', line }));
  let i = 0;
  let j = 0;
  while (i < from.length || j < to.length) {
    if (i < from.length && j < to.length && from[i] === to[j]) {
      out.push({ op: 'ctx', line: from[i] ?? '' });
      i++;
      j++;
    } else if (j >= to.length || (i < from.length && at(i + 1, j) >= at(i, j + 1))) {
      out.push({ op: 'del', line: from[i] ?? '' });
      i++;
    } else {
      out.push({ op: 'add', line: to[j] ?? '' });
      j++;
    }
  }
  for (const line of left.slice(left.length - end)) out.push({ op: 'ctx', line });
  return out;
}
