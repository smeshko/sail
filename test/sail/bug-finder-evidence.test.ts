// The bug finder's check-evidence script and the two pure functions its workflow routes with.
import { expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chosen, toFollowUp } from '../../.sail/workflows/bug-finder/route';
import type { Candidate, Selection } from '../../.sail/workflows/bug-finder/schemas';
import { withTempRepo } from '../helpers/temp-repo';

const SCRIPT = join(
  import.meta.dir,
  '..',
  '..',
  '.sail',
  'workflows',
  'bug-finder',
  'stages',
  '04-check-evidence',
  'check-evidence.mjs',
);

const candidate = (title: string, ...evidence: [string, number][]): Candidate => ({
  title,
  description: `${title}, in detail.`,
  trigger: '`sail x --y`',
  evidence: evidence.map(([file, line]) => ({ file, line, shows: `what ${file} shows` })),
});

/** Runs the script with a workspace holding `src/a.ts` (3 lines) and a directory `src/dir`. */
async function check(candidates: Candidate[]) {
  return withTempRepo(async (repo) => {
    mkdirSync(join(repo.dir, 'src', 'dir'), { recursive: true });
    writeFileSync(join(repo.dir, 'src', 'a.ts'), 'one\ntwo\nthree\n');
    const outside = join(repo.home, 'secret.ts');
    writeFileSync(outside, 'a\nb\n');
    symlinkSync(outside, join(repo.dir, 'src', 'link.ts'));
    const input = join(repo.home, 'candidates.json');
    writeFileSync(input, JSON.stringify({ candidates }));
    const result = Bun.spawnSync([process.execPath, SCRIPT], {
      cwd: repo.dir,
      env: { ...repo.env, WORKSPACE: repo.dir, INPUT_CANDIDATES: input },
    });
    return { code: result.exitCode, output: JSON.parse(result.stdout.toString().trim()) };
  });
}

test('a candidate whose citations name existing files and lines within them is kept, unchanged', async () => {
  const good = candidate('Good', ['src/a.ts', 1], ['src/a.ts', 3]);
  const { code, output } = await check([good]);
  expect(code).toBe(0);
  expect(output).toEqual({ kept: [good], dropped: [] });
});

test.each([
  ['a missing file', 'src/no-such-file.ts', 1],
  ['a path outside the workspace', '../outside.ts', 1],
  ['an absolute path', '/etc/hosts', 1],
  ['a directory', 'src/dir', 1],
  ['a line past the end of the file', 'src/a.ts', 9999],
  ['a symlink out of the workspace', 'src/link.ts', 1],
])(
  'a candidate citing %s is dropped with a problem naming the path, and the script exits 0',
  async (_name, file, line) => {
    const { code, output } = await check([candidate('Bad', [file, line])]);
    expect(code).toBe(0);
    expect(output.kept).toEqual([]);
    expect(output.dropped).toHaveLength(1);
    expect(output.dropped[0].title).toBe('Bad');
    expect(output.dropped[0].problems.join('\n')).toContain(file);
  },
);

test('one bad citation drops a candidate whose other citation is good, and the next candidate is kept', async () => {
  const { output } = await check([
    candidate('Mixed', ['src/a.ts', 1], ['src/gone.ts', 1]),
    candidate('Fine', ['src/a.ts', 2]),
  ]);
  expect(output.kept.map((each: Candidate) => each.title)).toEqual(['Fine']);
  expect(output.dropped.map((each: { title: string }) => each.title)).toEqual(['Mixed']);
});

test('toFollowUp is a bug with the trigger, ending with an Evidence list of each file:line and what it shows', () => {
  const followUp = toFollowUp(candidate('Crash', ['src/a.ts', 2], ['src/b.ts', 7]));
  expect(followUp).toEqual({
    title: 'Crash',
    description:
      'Crash, in detail.\n\nEvidence:\n- `src/a.ts:2`: what src/a.ts shows\n- `src/b.ts:7`: what src/b.ts shows',
    type: 'bug',
    trigger: '`sail x --y`',
    fromReview: false,
  });
});

const all = { real: true, shown: true, reached: true, uncovered: true, worth: true, why: 'ok' };
const kept = [candidate('A', ['src/a.ts', 1]), candidate('B', ['src/a.ts', 2])];
const select = (judged: Selection['judged'], selected: number | null): Selection => ({ judged, selected });

test('chosen returns the selected candidate when its five booleans are true', () => {
  expect(
    chosen(
      kept,
      select(
        [
          { candidate: 0, ...all },
          { candidate: 1, ...all },
        ],
        1,
      ),
    ),
  ).toEqual(kept[1] ?? null);
});

test.each([
  ['selected is null', select([{ candidate: 0, ...all }], null)],
  ['selected is past the kept candidates', select([{ candidate: 2, ...all }], 2)],
  ['selected is negative', select([{ candidate: 0, ...all }], -1)],
  ['selected has no judged entry', select([{ candidate: 0, ...all }], 1)],
  ...(['real', 'shown', 'reached', 'uncovered', 'worth'] as const).map(
    (point) => [`${point} is false`, select([{ candidate: 0, ...all, [point]: false }], 0)] as [string, Selection],
  ),
])('chosen returns null when %s', (_name, selection) => {
  expect(chosen(kept, selection)).toBeNull();
});
