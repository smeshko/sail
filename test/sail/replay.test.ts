// The review's replay rules: which changed paths start a replay, how two sets of scores compare, and what is clean.
import { expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '../..');
const lib = (await import(join(ROOT, 'packages/sail-workflows/lib/review/replay.mjs'))) as {
  replayPaths(changed: string[], guardCodeDirs: string[]): string[];
  compareScores(
    base: { agreement: number; passRate: number; costPerRun: number },
    changed: { agreement: number; passRate: number; costPerRun: number },
    costMarginPercent: number,
  ): string[];
  replayOutcome(input: {
    paths: string[];
    base: { agreement: number; passRate: number; costPerRun: number; spentUsd: number };
    changed: { agreement: number; passRate: number; costPerRun: number; spentUsd: number };
    limits: { costMarginPercent: number; capUsd: number };
  }): Record<string, unknown>;
  gateHandOver(input: {
    touched: string[];
    replay: { paths: string[]; clean: boolean; reason: string | null; dropped: string[] } | null;
    headSha: string;
    replayedHead: string;
  }): string | null;
  notClean(
    paths: string[],
    limits: { costMarginPercent: number; capUsd: number },
    reason: string,
  ): Record<string, unknown>;
};
const gate = (await import(join(ROOT, '.sail/lib/gate-files.mjs'))) as {
  GUARD_CODE_DIRS: string[];
  isGateFile(path: string): boolean;
};
const LIMITS = { costMarginPercent: 20, capUsd: 10 };
const scores = (agreement: number, passRate: number, costPerRun: number, spentUsd = 1) => ({
  agreement,
  passRate,
  costPerRun,
  spentUsd,
});

test('replayPaths keeps a review stage prompt, a resume prompt and the two review settings files', () => {
  const kept = [
    'packages/sail-workflows/stages/judge/prompt.md',
    'packages/sail-workflows/stages/fix/resume.md',
    '.sail/workflows/review/stages/06-review-architecture/prompt.md',
    '.sail/workflows/review/settings.json',
    '.sail/workflows/review-light/settings.json',
  ];
  expect(lib.replayPaths(['notes.txt', ...kept], gate.GUARD_CODE_DIRS)).toEqual(kept);
});

test('replayPaths drops code, other workflows, templates and nested notes', () => {
  const dropped = [
    'notes.txt',
    'packages/sail-workflows/stages/judge/stage.ts',
    'packages/sail-workflows/stages/open/prompt.md',
    '.sail/workflows/groom/settings.json',
    '.sail/workflows/factory/stages/20-implement/prompt.md',
    '.sail/expertise/on-disk-state.md',
    'packages/sail-workflows/stages/judge/notes/deep.md',
  ];
  expect(lib.replayPaths(dropped, gate.GUARD_CODE_DIRS)).toEqual([]);
});

test('every committed .md in a folder replayPaths accepts is a prompt, resume prompt or system file its stage names', () => {
  const folders = [
    ...gate.GUARD_CODE_DIRS.filter((dir) => dir.startsWith('packages/sail-workflows/stages/')),
    ...readdirSync(join(ROOT, 'packages/sail-workflows/workflows/review/stages')).map(
      (name) => `packages/sail-workflows/workflows/review/stages/${name}/`,
    ),
  ];
  const checked: string[] = [];
  for (const dir of folders) {
    const abs = join(ROOT, dir);
    if (!existsSync(abs)) continue;
    for (const file of readdirSync(abs).filter((name) => name.endsWith('.md'))) {
      expect(lib.replayPaths([`${dir}${file}`], gate.GUARD_CODE_DIRS)).toEqual([`${dir}${file}`]);
      const stage = readFileSync(join(abs, 'stage.ts'), 'utf8');
      // A reviewer() stage gets `./prompt.md` from the helper; any other names its file as a prompt option.
      const named = new RegExp(`(prompt|resumePrompt|memoryPrompt|system): '\\./${file.replace('.', '\\.')}'`);
      const byReviewer = file === 'prompt.md' && stage.includes('reviewer(');
      expect(named.test(stage) || byReviewer).toBe(true);
      checked.push(`${dir}${file}`);
    }
  }
  expect(checked.length).toBeGreaterThan(8);
});

test('compareScores reports a lower agreement as dropped however small', () => {
  expect(lib.compareScores(scores(0.9, 0.8, 0.4), scores(0.89, 0.8, 0.4), 20)).toEqual(['agreement']);
});

test('compareScores reports a lower pass rate as dropped however small', () => {
  expect(lib.compareScores(scores(0.9, 0.8, 0.4), scores(0.9, 0.79, 0.4), 20)).toEqual(['pass rate']);
});

test('compareScores holds $ per run within the margin and drops it past the margin', () => {
  expect(lib.compareScores(scores(0.9, 0.8, 0.4), scores(0.9, 0.8, 0.48), 20)).toEqual([]);
  expect(lib.compareScores(scores(0.9, 0.8, 0.4), scores(0.9, 0.8, 0.49), 20)).toEqual(['$ per run']);
});

test('compareScores names every score that dropped, in order, and none when scores rose', () => {
  expect(lib.compareScores(scores(0.9, 0.8, 0.4), scores(0.5, 0.5, 1), 20)).toEqual([
    'agreement',
    'pass rate',
    '$ per run',
  ]);
  expect(lib.compareScores(scores(0.5, 0.5, 1), scores(0.9, 0.8, 0.4), 20)).toEqual([]);
});

test('replayOutcome is clean with both scores and what dropped when the spend is within the cap', () => {
  const out = lib.replayOutcome({
    paths: ['a.md'],
    base: scores(0.9, 0.8, 0.4, 3),
    changed: scores(0.8, 0.8, 0.4, 3),
    limits: LIMITS,
  });
  expect(out).toEqual({
    paths: ['a.md'],
    clean: true,
    reason: null,
    base: { agreement: 0.9, passRate: 0.8, costPerRun: 0.4 },
    changed: { agreement: 0.8, passRate: 0.8, costPerRun: 0.4 },
    dropped: ['agreement'],
    costMarginPercent: 20,
    capUsd: 10,
    spentUsd: 6,
  });
});

test('replayOutcome is not clean, with the cap reason and no scores, when the replays spent over the cap', () => {
  const out = lib.replayOutcome({
    paths: ['a.md'],
    base: scores(0.9, 0.8, 0.4, 6),
    changed: scores(0.9, 0.8, 0.4, 5),
    limits: LIMITS,
  });
  expect(out).toEqual({
    paths: ['a.md'],
    clean: false,
    reason: 'the replays spent $11.00, over the cap of $10.00',
    base: null,
    changed: null,
    dropped: [],
    costMarginPercent: 20,
    capUsd: 10,
    spentUsd: 11,
  });
});

test('replayOutcome stays clean when the spend equals the cap', () => {
  const out = lib.replayOutcome({
    paths: [],
    base: scores(0.9, 0.8, 0.4, 5),
    changed: scores(0.9, 0.8, 0.4, 5),
    limits: LIMITS,
  });
  expect(out.clean).toBe(true);
});

test('notClean carries the reason, the limits and no scores', () => {
  expect(lib.notClean(['a.md'], LIMITS, 'boom')).toEqual({
    paths: ['a.md'],
    clean: false,
    reason: 'boom',
    base: null,
    changed: null,
    dropped: [],
    costMarginPercent: 20,
    capUsd: 10,
    spentUsd: null,
  });
});

test('replay-limits.json holds the margin and the cap, and nothing else', () => {
  const limits = JSON.parse(readFileSync(join(ROOT, 'packages/sail-workflows/lib/review/replay-limits.json'), 'utf8'));
  expect(limits).toEqual({ costMarginPercent: 20, capUsd: 10 });
});

test('both replay files are gate files', () => {
  expect(gate.isGateFile('packages/sail-workflows/lib/review/replay.mjs')).toBe(true);
  expect(gate.isGateFile('packages/sail-workflows/lib/review/replay-limits.json')).toBe(true);
});

const SETTINGS = '.sail/workflows/review/settings.json';
const LIGHT_SETTINGS = '.sail/workflows/review-light/settings.json';
const HEAD = 'aaaaaaa1111111';
const replayOf = (over: Record<string, unknown> = {}) => ({
  paths: [SETTINGS, LIGHT_SETTINGS],
  clean: true,
  reason: null,
  dropped: [] as string[],
  ...over,
});
const handOver = (touched: string[], replay: ReturnType<typeof replayOf> | null, replayedHead = HEAD) =>
  lib.gateHandOver({ touched, replay, headSha: HEAD, replayedHead });
const PLAIN = (list: string) => `the pull request changes gate files: ${list}; a person merges it`;

test('gateHandOver: no touched gate file gives null', () => {
  expect(handOver([], null)).toBeNull();
});

test('gateHandOver: a settings file with a clean replay on the same head gives null', () => {
  expect(handOver([SETTINGS], replayOf())).toBeNull();
});

test('gateHandOver: the review-light settings file, which no replay entry reads, is handed over though clean', () => {
  const light = `the pull request changes gate files: ${LIGHT_SETTINGS}, which no replay entry reads; a person merges it`;
  expect(handOver([LIGHT_SETTINGS], replayOf())).toBe(light);
  expect(handOver([SETTINGS, LIGHT_SETTINGS], replayOf())).toBe(
    `the pull request changes gate files: ${SETTINGS}, ${LIGHT_SETTINGS}, which no replay entry reads; a person merges it`,
  );
});

test('gateHandOver: settings plus another gate file gives the plain message', () => {
  expect(handOver([SETTINGS, 'bunfig.toml'], replayOf())).toBe(PLAIN(`${SETTINGS}, bunfig.toml`));
});

test('gateHandOver: a review workflow file alone gives the plain message', () => {
  const file = '.sail/workflows/review/workflow.ts';
  expect(handOver([file], replayOf())).toBe(PLAIN(file));
});

test('gateHandOver: no replay says no replay scored', () => {
  expect(handOver([SETTINGS], null)).toBe(
    `the pull request changes gate files: ${SETTINGS}, which no replay scored; a person merges it`,
  );
});

test('gateHandOver: a settings file the replay did not name says no replay scored', () => {
  expect(handOver([SETTINGS], replayOf({ paths: [LIGHT_SETTINGS] }))).toBe(
    `the pull request changes gate files: ${SETTINGS}, which no replay scored; a person merges it`,
  );
});

test('gateHandOver: a replay that is not clean gives its reason', () => {
  const reason = 'the replays spent $12.00, over the cap of $10.00';
  expect(handOver([SETTINGS], replayOf({ clean: false, reason }))).toBe(
    `the pull request changes gate files: ${SETTINGS}, and has no clean replay: ${reason}; a person merges it`,
  );
});

test('gateHandOver: a dropped score names what dropped', () => {
  expect(handOver([SETTINGS], replayOf({ dropped: ['agreement', '$ per run'] }))).toBe(
    `the pull request changes gate files: ${SETTINGS}, and its replay dropped agreement, $ per run; a person merges it`,
  );
});

test('gateHandOver: a moved head names both heads cut to 7 characters', () => {
  expect(handOver([SETTINGS], replayOf(), 'bbbbbbb2222222')).toBe(
    `the pull request changes gate files: ${SETTINGS}, and its head moved to aaaaaaa since the replay ran on bbbbbbb; a person merges it`,
  );
});
