// scripts/replay-set.ts on a repository of its own, with fake ports: a workflow `check` whose settings.json holds a cut,
// an agent stage `judge` answered by the fake harness and a script stage `gate` that compares a recorded score to the cut.
import { expect, test } from 'bun:test';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { addEntry, replaySet } from '../../scripts/replay-set';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

const FIXTURE = join(import.meta.dir, '..', 'fixtures', 'repo', '.sail');

const JUDGE = `import { agent, file, z } from 'sail';
export const judge = agent('judge', {
  prompt: './prompt.md',
  consumes: { brief: file('brief.md') },
  output: z.object({ verdict: z.enum(['ok', 'bad']), resolved: z.boolean().optional() }),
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
const CHECK = `import { workflow, z } from 'sail';
import { ticket } from 'sail/intakes';
export default workflow(
  'check',
  { intake: ticket, version: 1, settings: z.object({ cut: z.number().max(1).default(0.5), clearYes: z.number().default(0.5) }) },
  async () => 'done',
);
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
    write(join(sail, 'workflows', 'check', 'workflow.ts'), CHECK);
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

test('a settings.json the workflow schema refuses, or that is no JSON, ends cannot finish with nothing run', async () => {
  await inWorld(async (world) => {
    const settings = join(world.sail, 'workflows', 'check', 'settings.json');
    for (const text of [JSON.stringify({ cut: 5 }), '{ "cut": 0.5, }']) {
      writeFileSync(settings, text);
      const { code, lines } = await world.run();
      expect(code).toBe(1);
      expect(lines.at(-1)).toStartWith('replay: not clean: cannot finish: pr-1-gate-1');
      expect(lines.at(-1)).toContain('settings.json');
      expect(trialDirs(world.repo)).toEqual([]);
    }
  });
}, 120_000);

test("a key settings.json leaves out takes the schema's default, as a run gets it", async () => {
  await inWorld(async (world) => {
    writeFileSync(join(world.sail, 'workflows', 'check', 'settings.json'), '{}');
    const { code, lines } = await world.run();
    expect(lines).toContain('pr-1-gate-1 passed $0.0000 agrees');
    expect(lines.at(-1)).toBe('replay: clean');
    expect(code).toBe(0);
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

test('a cap spent by earlier trials stops the replay before the agent is called again', async () => {
  await inWorld(async (world) => {
    world.entry('pr-1-judge-1', { recorded: { outcome: 'done', costUsd: 0.1 } });
    world.cap(1.2);
    world.harness({ outcome: 'done', output: { verdict: 'ok' }, usage: { costUsd: 1.2 } });
    const { code, lines } = await world.run({ trials: 2 });
    expect(lines.at(-1)).toBe(
      'replay: not clean: passed the cap: spent $1.2000 of the cap $1.2000 before pr-1-judge-1',
    );
    expect(code).toBe(1);
    expect(trialDirs(world.repo).filter((dir) => dir.startsWith('pr-1-judge-1'))).toEqual(['pr-1-judge-1-1']);
  });
}, 120_000);

test("an agent trial's budget is what is left of the cap, and running out of it ends passed the cap", async () => {
  await inWorld(async (world) => {
    world.entry('pr-1-judge-1', { recorded: { outcome: 'done', costUsd: 0.1 } });
    world.cap(2);
    world.harness({ outcome: 'done', output: { verdict: 'ok' }, turns: 2, usage: { costUsd: 1.4 } });
    const { code, lines } = await world.run({ trials: 2 });
    expect(lines.at(-1)).toBe(
      'replay: not clean: passed the cap: pr-1-judge-1 ran out of what was left of the cap $2.0000',
    );
    expect(code).toBe(1);
    const [id] = readdirSync(join(world.repo.dir, '.sail-runs', 'replays'));
    const second = join(world.repo.dir, '.sail-runs', 'replays', id ?? '', 'pr-1-judge-1-2');
    const [result] = (readdirSync(second, { recursive: true }) as string[]).filter((path) =>
      path.endsWith('result.json'),
    );
    expect(readFileSync(join(second, result ?? ''), 'utf8')).toContain('maxUsd 0.6');
  });
}, 120_000);

test('a trial whose boolean verdict differs from the expected result differs', async () => {
  await inWorld(async (world) => {
    write(
      join(world.sail, 'replay', 'pr-1-judge-1', 'expected.json'),
      JSON.stringify({ outcome: 'done', output: { verdict: 'ok', resolved: true } }),
    );
    world.harness({ outcome: 'done', output: { verdict: 'ok', resolved: false }, usage: { costUsd: 0.1 } });
    const { code, lines } = await world.run();
    expect(lines).toContain('pr-1-judge-1 done $0.1000 differs');
    expect(lines).toContain('agreement 1/2 (50%)');
    expect(code).toBe(0);
  });
}, 120_000);

// A stage named as the review's jev-fix, whose verdict is only in its note: empty when every finding is a clear yes.
const JEV_FIX = `import { script, value, z } from 'sail';
export const jevFix = script('jev-fix', {
  run: './run.sh',
  consumes: { thresholds: value(z.object({ clearYes: z.number() })), score: value(z.number()) },
  output: z.object({ asked: z.boolean(), note: z.string(), threshold: z.number(), answers: z.array(z.object({ id: z.string(), yes: z.number() })) }),
});
`;
const JEV_FIX_RUN = `#!/bin/bash
cut=$(tr -d ' \\n' < "$INPUT_THRESHOLDS" | sed 's/.*"clearYes":\\([0-9.]*\\).*/\\1/')
score=$(cat "$INPUT_SCORE")
if awk -v s="$score" -v c="$cut" 'BEGIN { exit !(s >= c) }'; then note=''; else note="not every finding is a clear yes (from $cut)"; fi
echo "{\\"asked\\":true,\\"note\\":\\"$note\\",\\"threshold\\":$cut,\\"answers\\":[{\\"id\\":\\"R1\\",\\"yes\\":$score}]}"
`;

test("a clearYes raised past a jev-fix entry's answer flips its verdict and lowers the agreement", async () => {
  await inWorld(async (world) => {
    write(join(world.sail, 'stages', 'jev-fix', 'stage.ts'), JEV_FIX);
    write(join(world.sail, 'stages', 'jev-fix', 'run.sh'), JEV_FIX_RUN);
    chmodSync(join(world.sail, 'stages', 'jev-fix', 'run.sh'), 0o755);
    const folder = join(world.sail, 'replay', 'pr-1-jev-fix-1');
    write(
      join(folder, 'entry.json'),
      JSON.stringify({
        ...jsonOf(join(world.sail, 'replay', 'pr-1-gate-1', 'entry.json')),
        stage: 'jev-fix',
        origin: '.sail/stages/jev-fix',
        key: 'jev-fix#1',
        settings: { thresholds: ['clearYes'] },
      }),
    );
    const clear = { asked: true, note: '', threshold: 0.5, answers: [{ id: 'R1', yes: 0.6 }] };
    write(join(folder, 'expected.json'), JSON.stringify({ outcome: 'passed', output: clear }));
    write(join(folder, 'in', 'score.json'), '0.6');
    const unchanged = await world.run();
    expect(unchanged.lines).toContain('pr-1-jev-fix-1 passed $0.0000 agrees');
    writeFileSync(join(world.sail, 'workflows', 'check', 'settings.json'), JSON.stringify({ cut: 0.5, clearYes: 0.7 }));
    const { code, lines } = await world.run();
    expect(lines).toContain('pr-1-jev-fix-1 passed $0.0000 differs');
    expect(lines).toContain('agreement 2/3 (67%)');
    expect(code).toBe(0);
  });
}, 120_000);

test('a corrected agent call counts every try it spent, so its first try cannot pass the cap unseen', async () => {
  await inWorld(async (world) => {
    world.cap(1.05);
    write(
      join(world.sail, 'fake', 'harness.json'),
      JSON.stringify({
        'judge#1': [
          { outcome: 'done', output: { verdict: 'meh' }, usage: { costUsd: 1 } },
          { outcome: 'done', output: { verdict: 'ok' }, usage: { costUsd: 0.1 } },
        ],
      }),
    );
    const { code, lines } = await world.run();
    expect(lines).toContain('pr-1-judge-1 done $1.1000 agrees');
    expect(lines.at(-1)).toStartWith('replay: not clean: passed the cap');
    expect(code).toBe(1);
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

test('a trial that throws ends cannot finish naming the entry, rather than rejecting', async () => {
  await inWorld(async (world) => {
    const brief = join(world.sail, 'replay', 'pr-1-judge-1', 'in', 'brief.md');
    chmodSync(brief, 0o000);
    const { code, lines } = await world.run();
    chmodSync(brief, 0o644);
    expect(code).toBe(1);
    expect(lines.at(-1)).toStartWith('replay: not clean: cannot finish: pr-1-judge-1');
    expect(lines.some((line) => line.startsWith('agreement'))).toBe(false);
  });
}, 120_000);

test("a trial runs at its entry's commit, not at the clone's HEAD", async () => {
  await inWorld(async (world) => {
    const { repo } = world;
    writeFileSync(join(repo.dir, 'marker.txt'), 'seen\n');
    repo.git('add', 'marker.txt');
    repo.git('commit', '-q', '-m', 'the commit the entry saw');
    const seen = repo.git('rev-parse', 'HEAD');
    writeFileSync(join(repo.dir, 'marker.txt'), 'later\n');
    repo.git('commit', '-q', '-am', 'a later commit');
    world.entry('pr-1-gate-1', { commit: seen });
    const run = join(world.sail, 'stages', 'gate', 'run.sh');
    writeFileSync(
      run,
      `#!/bin/bash\nif [ "$(cat marker.txt)" = seen ]; then echo '{"verdict":"over"}'; else echo '{"verdict":"under"}'; fi\n`,
    );
    const { code, lines } = await world.run();
    expect(lines).toContain('pr-1-gate-1 passed $0.0000 agrees');
    expect(code).toBe(0);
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

// ---- add: copying a recorded call into the set ----

const GOLDEN = join(import.meta.dir, '..', 'fixtures', 'runs', 'FAKE-1-01M3BWNZM08Q4T6V2XRJ5KWD3N');

/** The golden run copied under the repository, its `spec` call made the judge's and its `tests` call the gate's. */
function recordedRun(world: World): string {
  const runDir = join(world.repo.dir, 'recorded-run');
  cpSync(GOLDEN, runDir, { recursive: true });
  const header = jsonOf(join(runDir, 'run.json')) as Record<string, any>;
  header.settings = { cut: 0.5, other: 2 };
  header.repository = { ...header.repository, baseSha: world.commit };
  header.workflow = { ...header.workflow, name: 'check' };
  header.stages.spec.origin = 'repo:.sail/stages/judge';
  header.stages.tests.origin = 'repo:.sail/stages/gate';
  writeFileSync(join(runDir, 'run.json'), JSON.stringify(header));
  const resultFile = join(runDir, '03-tests', 'call-1', 'result.json');
  chmodSync(resultFile, 0o644);
  writeFileSync(resultFile, JSON.stringify({ ...jsonOf(resultFile), outcome: 'passed', output: { verdict: 'over' } }));
  const journalFile = join(runDir, 'journal.ndjson');
  chmodSync(journalFile, 0o644);
  writeFileSync(
    journalFile,
    readFileSync(journalFile, 'utf8')
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        return JSON.stringify(parsed.key === 'tests#1' ? { ...parsed, outcome: 'passed' } : parsed);
      })
      .join('\n'),
  );
  mkdirSync(join(runDir, '03-tests', 'call-1', 'in'), { recursive: true });
  writeFileSync(join(runDir, '03-tests', 'call-1', 'in', 'thresholds.json'), '{"cut":0.5}');
  writeFileSync(join(runDir, '03-tests', 'call-1', 'in', 'score.json'), '0.6');
  return runDir;
}

const add = (world: World, runDir: string, stage: string, extra: { call?: number; commit?: string } = {}) => {
  const out: string[] = [];
  const err: string[] = [];
  return addEntry({
    cwd: world.repo.dir,
    runDir,
    stage,
    ...extra,
    env: world.repo.env,
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
  }).then((code) => ({ code, out: out.join(''), err: err.join('') }));
};
const setFolder = (world: World, id: string) => join(world.sail, 'replay', id);

test("add copies a script call's in/, its recorded outcome and output, its base commit, and names the settings binding", async () => {
  await inWorld(async (world) => {
    const runDir = recordedRun(world);
    const { code, out } = await add(world, runDir, 'tests', { call: 1 });
    expect(code).toBe(0);
    expect(out).toContain('FAKE-1-tests-1');
    const folder = setFolder(world, 'FAKE-1-tests-1');
    expect(readFileSync(join(folder, 'in', 'thresholds.json'), 'utf8')).toBe('{"cut":0.5}');
    expect(readFileSync(join(folder, 'in', 'score.json'), 'utf8')).toBe('0.6');
    expect(jsonOf(join(folder, 'expected.json'))).toEqual({ outcome: 'passed', output: { verdict: 'over' } });
    expect(jsonOf(join(folder, 'entry.json'))).toMatchObject({
      stage: 'tests',
      origin: '.sail/stages/gate',
      workflow: 'check',
      kind: 'script',
      key: 'tests#1',
      call: 1,
      commit: world.commit,
      settings: { thresholds: ['cut'] },
    });
  });
}, 120_000);

test("add writes the machine's home directory as $HOME in the recorded output too", async () => {
  await inWorld(async (world) => {
    const runDir = recordedRun(world);
    const resultFile = join(runDir, '03-tests', 'call-1', 'result.json');
    writeFileSync(
      resultFile,
      JSON.stringify({
        ...jsonOf(resultFile),
        output: { verdict: 'over', denylist: `${world.repo.home}/.sail/list.txt` },
      }),
    );
    const { code } = await add(world, runDir, 'tests', { call: 1 });
    expect(code).toBe(0);
    expect(jsonOf(join(setFolder(world, 'FAKE-1-tests-1'), 'expected.json')).output).toEqual({
      verdict: 'over',
      denylist: '$HOME/.sail/list.txt',
    });
  });
}, 120_000);

test("add on an agent call writes no settings and records the call's cost and model", async () => {
  await inWorld(async (world) => {
    const runDir = recordedRun(world);
    expect((await add(world, runDir, 'spec')).code).toBe(0);
    const entry = jsonOf(join(setFolder(world, 'FAKE-1-spec-1'), 'entry.json'));
    expect(entry.settings).toBeUndefined();
    expect(entry.recorded).toEqual({ outcome: 'done', costUsd: 0.3125, model: 'claude-opus-5-5' });
    expect(readFileSync(join(setFolder(world, 'FAKE-1-spec-1'), 'in', 'brief.md'), 'utf8')).toBe(
      readFileSync(join(GOLDEN, '01-spec', 'call-1', 'in', 'brief.md'), 'utf8'),
    );
  });
}, 120_000);

test('the entries add wrote are read as a set and replayed clean', async () => {
  await inWorld(async (world) => {
    const runDir = recordedRun(world);
    expect((await add(world, runDir, 'spec')).code).toBe(0);
    expect((await add(world, runDir, 'tests', { call: 1 })).code).toBe(0);
    const { code, lines } = await world.run();
    expect(lines.at(-1)).toBe('replay: clean');
    expect(lines).toContain('FAKE-1-tests-1 passed $0.0000 agrees');
    expect(code).toBe(0);
  });
}, 120_000);

test('add refuses an unknown stage, an id already in the set and a commit the clone lacks, writing nothing', async () => {
  await inWorld(async (world) => {
    const runDir = recordedRun(world);
    const before = readdirSync(join(world.sail, 'replay')).sort();
    const unknown = await add(world, runDir, 'nope');
    expect([unknown.code, unknown.err]).toEqual([1, expect.stringContaining("no stage 'nope'")]);
    const lacking = await add(world, runDir, 'spec', { commit: 'c'.repeat(40) });
    expect([lacking.code, lacking.err]).toEqual([1, expect.stringContaining('c'.repeat(40))]);
    expect(readdirSync(join(world.sail, 'replay')).sort()).toEqual(before);
    expect((await add(world, runDir, 'spec')).code).toBe(0);
    const again = await add(world, runDir, 'spec');
    expect([again.code, again.err]).toEqual([1, expect.stringContaining('FAKE-1-spec-1 is already in the set')]);
  });
}, 120_000);

test('a copied file with a non-allowed tracker key is reported by file and line, and add exits 1', async () => {
  await inWorld(async (world) => {
    const runDir = recordedRun(world);
    const brief = join(runDir, '01-spec', 'call-1', 'in', 'brief.md');
    chmodSync(brief, 0o644);
    const text = `${readFileSync(brief, 'utf8').trimEnd()}\nsee ABC-123 and ${world.repo.home}/x\n`;
    writeFileSync(brief, text);
    const line = text.trimEnd().split('\n').length;
    const { code, out } = await add(world, runDir, 'spec');
    expect(code).toBe(1);
    expect(out).toContain(`.sail/replay/FAKE-1-spec-1/in/brief.md:${line}: key\n`);
    // The machine's home directory is written as $HOME in the copy, so no home path is left to flag.
    expect(readFileSync(join(setFolder(world, 'FAKE-1-spec-1'), 'in', 'brief.md'), 'utf8')).toContain('$HOME/x');
  });
}, 120_000);

test("add records a stage of the repository's workflow package by its path in the repository, and refuses another package's", async () => {
  await inWorld(async (world) => {
    const pkg = join(world.repo.dir, 'packages', 'shared');
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: 'shared-workflows', version: '1.0.0' }));
    appendFileSync(join(world.sail, 'project.yaml'), '\nworkflowPackage: { path: packages/shared, version: 1.0.0 }\n');
    const runDir = recordedRun(world);
    const header = jsonOf(join(runDir, 'run.json')) as Record<string, any>;
    header.stages.spec.origin = 'package:shared-workflows/stages/judge';
    header.stages.tests.origin = 'package:other/stages/gate';
    writeFileSync(join(runDir, 'run.json'), JSON.stringify(header));
    expect((await add(world, runDir, 'spec')).code).toBe(0);
    expect(jsonOf(join(setFolder(world, 'FAKE-1-spec-1'), 'entry.json')).origin).toBe('packages/shared/stages/judge');
    const refused = await add(world, runDir, 'tests', { call: 1 });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('tests comes from package:other/stages/gate, not from this repository');
  });
}, 120_000);
