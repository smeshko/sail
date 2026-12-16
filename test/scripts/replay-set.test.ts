// scripts/replay-set.ts on a repository of its own, with fake ports: a workflow `check` whose settings.json holds a cut,
// an agent stage `judge` answered by the fake harness and a script stage `gate` that compares a recorded score to the cut.
import { expect, test } from 'bun:test';
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaySet } from '../../scripts/replay-set';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const FIXTURE = join(import.meta.dir, '..', 'fixtures', 'repo', '.sail');

const JUDGE = `import { agent, file, z } from 'sail';
export const judge = agent('judge', {
  prompt: './prompt.md',
  consumes: { brief: file('brief.md') },
  output: z.object({ verdict: z.enum(['ok', 'bad']) }),
  permissions: { read: ['**'] },
  budget: { maxTurns: 5, maxUsd: 5, maxMinutes: 5 },
});
`;
const GATE = `import { script, value, z } from 'sail';
export const gate = script('gate', {
  run: './run.sh',
  consumes: { thresholds: value(z.object({ cut: z.number() })), score: value(z.number()) },
  output: z.object({ verdict: z.enum(['over', 'under']) }),
});
`;
const GATE_RUN = `#!/bin/bash
cut=$(tr -d ' \\n' < "$INPUT_THRESHOLDS" | sed 's/.*"cut":\\([0-9.]*\\).*/\\1/')
score=$(cat "$INPUT_SCORE")
if awk -v s="$score" -v c="$cut" 'BEGIN { exit !(s > c) }'; then echo '{"verdict":"over"}'; else echo '{"verdict":"under"}'; fi
`;

interface World {
  repo: TempRepo;
  sail: string;
  commit: string;
  run(options?: { trials?: number }): Promise<{ code: number; lines: string[] }>;
  harness(answer: unknown): void;
  cap(maxUsd: number): void;
  entry(id: string, patch: Record<string, unknown>): void;
}

const jsonOf = (path: string) => JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
const write = (path: string, text: string) => {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
};

async function inWorld(body: (world: World) => Promise<void>): Promise<void> {
  await withTempRepo(async (repo) => {
    const sail = join(repo.dir, '.sail');
    mkdirSync(sail, { recursive: true });
    cpSync(join(FIXTURE, 'project.yaml'), join(sail, 'project.yaml'));
    cpSync(join(FIXTURE, 'fake'), join(sail, 'fake'), { recursive: true });
    write(join(sail, 'stages', 'judge', 'stage.ts'), JUDGE);
    write(join(sail, 'stages', 'judge', 'prompt.md'), 'Judge the brief.\n');
    write(join(sail, 'stages', 'gate', 'stage.ts'), GATE);
    write(join(sail, 'stages', 'gate', 'run.sh'), GATE_RUN);
    chmodSync(join(sail, 'stages', 'gate', 'run.sh'), 0o755);
    write(join(sail, 'workflows', 'check', 'settings.json'), JSON.stringify({ cut: 0.5 }));
    const commit = repo.git('rev-parse', 'HEAD');
    const set = join(sail, 'replay');
    const base = {
      workflow: 'check',
      runId: 'pr-1',
      call: 1,
      commit,
      recorded: { outcome: 'done', costUsd: 0.5 },
    };
    write(
      join(set, 'pr-1-judge-1', 'entry.json'),
      JSON.stringify({ ...base, stage: 'judge', origin: '.sail/stages/judge', kind: 'agent', key: 'judge#1' }),
    );
    write(join(set, 'pr-1-judge-1', 'expected.json'), JSON.stringify({ outcome: 'done', output: { verdict: 'ok' } }));
    write(join(set, 'pr-1-judge-1', 'in', 'brief.md'), 'a brief\n');
    write(
      join(set, 'pr-1-gate-1', 'entry.json'),
      JSON.stringify({
        ...base,
        stage: 'gate',
        origin: '.sail/stages/gate',
        kind: 'script',
        key: 'gate#1',
        recorded: { outcome: 'passed', costUsd: 0.5 },
        settings: { thresholds: ['cut'] },
      }),
    );
    write(
      join(set, 'pr-1-gate-1', 'expected.json'),
      JSON.stringify({ outcome: 'passed', output: { verdict: 'over' } }),
    );
    write(join(set, 'pr-1-gate-1', 'in', 'score.json'), '0.6');
    write(join(set, 'cap.json'), JSON.stringify({ maxUsd: 10 }));
    const world: World = {
      repo,
      sail,
      commit,
      run: async (options = {}) => {
        const lines: string[] = [];
        const code = await replaySet({
          cwd: repo.dir,
          trials: options.trials ?? 1,
          env: repo.env,
          stdout: (text) => lines.push(...text.split('\n').filter((line) => line !== '')),
          stderr: () => undefined,
        });
        return { code, lines };
      },
      harness: (answer) => write(join(sail, 'fake', 'harness.json'), JSON.stringify({ 'judge#1': [answer] })),
      cap: (maxUsd) => write(join(set, 'cap.json'), JSON.stringify({ maxUsd })),
      entry: (id, patch) =>
        write(join(set, id, 'entry.json'), JSON.stringify({ ...jsonOf(join(set, id, 'entry.json')), ...patch })),
    };
    world.harness({ outcome: 'done', output: { verdict: 'ok' }, usage: { costUsd: 0.1 } });
    await body(world);
    // No worktree is left, whatever the replay ended with.
    expect(repo.git('worktree', 'list').split('\n')).toHaveLength(1);
  });
}

const trialDirs = (repo: TempRepo) => {
  const replays = join(repo.dir, '.sail-runs', 'replays');
  return existsSync(replays) ? readdirSync(replays).flatMap((id) => readdirSync(join(replays, id))) : [];
};
const SCORES = ['agreement 2/2 (100%)', 'pass rate 2/2 (100%)'];

test('an unchanged definition prints the header, a line per trial, the three scores and clean', async () => {
  await inWorld(async (world) => {
    const { code, lines } = await world.run();
    expect(lines).toEqual([
      'replay: 2 entries, 1 trial each, estimate $1.0000 of cap $10.0000',
      'pr-1-gate-1 passed $0.0000 agrees',
      'pr-1-judge-1 done $0.1000 agrees',
      ...SCORES,
      '$ per run $0.1000 (1 run)',
      'replay: clean',
    ]);
    expect(code).toBe(0);
  });
}, 120_000);

test('after the judge prompt is edited the replay still prints the scores, and the trial ran the edited prompt', async () => {
  await inWorld(async (world) => {
    writeFileSync(join(world.sail, 'stages', 'judge', 'prompt.md'), 'Judge the brief, strictly, EDITED-PROMPT.\n');
    const { code, lines } = await world.run();
    expect(code).toBe(0);
    expect(lines.slice(-4, -1).map((line) => line.split(' ')[0])).toEqual(['agreement', 'pass', '$']);
    expect(lines.at(-1)).toBe('replay: clean');
    const replays = join(world.repo.dir, '.sail-runs', 'replays');
    const [id] = readdirSync(replays);
    const callDir = join(replays, id ?? '', 'pr-1-judge-1-1');
    const prompts = (readdirSync(callDir, { recursive: true }) as string[]).filter((path) =>
      path.endsWith('prompt.md'),
    );
    expect(prompts.map((path) => readFileSync(join(callDir, path), 'utf8')).join('')).toContain('EDITED-PROMPT');
  });
}, 120_000);

test('a threshold raised past the recorded score makes the gate trial differ and lowers the agreement', async () => {
  await inWorld(async (world) => {
    writeFileSync(join(world.sail, 'workflows', 'check', 'settings.json'), JSON.stringify({ cut: 0.7 }));
    const { code, lines } = await world.run();
    expect(code).toBe(0);
    expect(lines).toContain('pr-1-gate-1 passed $0.0000 differs');
    expect(lines).toContain('agreement 1/2 (50%)');
    expect(lines).toContain('pass rate 2/2 (100%)');
    expect(lines.at(-1)).toBe('replay: clean');
  });
}, 120_000);

test('an estimate over the cap runs nothing and ends would pass the cap', async () => {
  await inWorld(async (world) => {
    world.cap(0.5);
    const { code, lines } = await world.run();
    expect(code).toBe(1);
    expect(lines.at(-1)).toStartWith('replay: not clean: would pass the cap');
    expect(lines.some((line) => line.startsWith('agreement'))).toBe(false);
    expect(trialDirs(world.repo)).toEqual([]);
  });
}, 120_000);

test('a session that spends past what is left of the cap ends passed the cap with no score line', async () => {
  await inWorld(async (world) => {
    world.cap(1.2);
    world.harness({ outcome: 'done', output: { verdict: 'ok' }, usage: { costUsd: 1.5 } });
    const { code, lines } = await world.run();
    expect(code).toBe(1);
    expect(lines.at(-1)).toStartWith('replay: not clean: passed the cap');
    expect(lines.some((line) => line.startsWith('agreement'))).toBe(false);
  });
}, 120_000);

test('a trial that ends error ends cannot finish naming the entry', async () => {
  await inWorld(async (world) => {
    world.harness({ outcome: 'error', message: 'the model is down' });
    const { code, lines } = await world.run();
    expect(code).toBe(1);
    expect(lines.at(-1)).toStartWith('replay: not clean: cannot finish: pr-1-judge-1');
    expect(lines.some((line) => line.startsWith('agreement'))).toBe(false);
  });
}, 120_000);

test('an entry whose commit is not in the repository ends cannot finish naming the entry, with nothing run', async () => {
  await inWorld(async (world) => {
    world.entry('pr-1-gate-1', { commit: 'b'.repeat(40) });
    const { code, lines } = await world.run();
    expect(code).toBe(1);
    expect(lines.at(-1)).toStartWith('replay: not clean: cannot finish: pr-1-gate-1');
    expect(lines.some((line) => line.startsWith('agreement'))).toBe(false);
    expect(trialDirs(world.repo)).toEqual([]);
  });
}, 120_000);

test('trials per entry multiply the estimate and the trial lines, and divide the cost per run', async () => {
  await inWorld(async (world) => {
    const { code, lines } = await world.run({ trials: 2 });
    expect(code).toBe(0);
    expect(lines[0]).toBe('replay: 2 entries, 2 trials each, estimate $2.0000 of cap $10.0000');
    expect(lines.filter((line) => line.startsWith('pr-1-judge-1'))).toHaveLength(2);
    expect(lines).toContain('agreement 4/4 (100%)');
    expect(lines).toContain('$ per run $0.1000 (1 run)');
  });
}, 120_000);
