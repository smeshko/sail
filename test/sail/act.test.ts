// sail's own groom act stage, run as a script on the fakes: a `related` the port kept as `blocks` is listed as such in
// the step's output and in the comment, and the block stays.
import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OWN_PACKAGE, writeOwnSail } from '../helpers/own-sail';
import { withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '..', '..');

test('a related on a pair that has blocks is listed as kept as blocks, in the output and the comment, and the block stands', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    const base = {
      description: '',
      state: { type: 'unstarted', name: 'Todo' },
      comments: [],
      links: [],
      attachments: [],
    };
    writeFileSync(
      join(repo.dir, '.sail', 'fake', 'tickets.json'),
      JSON.stringify({
        tickets: [
          { ...base, ticketKey: 'FAKE-1', title: 'One', labels: ['groom'] },
          { ...base, ticketKey: 'FAKE-2', title: 'Two', labels: [], prerequisites: ['FAKE-1'] },
          { ...base, ticketKey: 'FAKE-3', title: 'Three', labels: [] },
        ],
      }),
    );
    mkdirSync(join(repo.home, 'act-out'));
    const out = realpathSync(join(repo.home, 'act-out'));
    const inputs: Record<string, string> = {};
    const verdict = {
      outcome: 'groomed',
      apply: [
        { kind: 'related', to: 'FAKE-2' },
        { kind: 'related', to: 'FAKE-3' },
      ],
      reported: [],
      questions: [],
      plan: null,
    };
    for (const [name, text] of [
      ['INPUT_TICKETKEY', 'FAKE-1'],
      ['INPUT_LABEL', 'groom'],
      ['INPUT_REPORT', 'Groomed.'],
      ['INPUT_ACTIONS', JSON.stringify(verdict)],
    ] as const) {
      inputs[name] = join(out, `${name}.in`);
      writeFileSync(inputs[name], text);
    }
    const env = {
      ...repo.env,
      ...inputs,
      PATH: `${join(ROOT, 'bin')}:${repo.env.PATH ?? ''}`,
      SAIL_BUN: process.execPath,
      SAIL_CONFIG: join(repo.dir, '.sail', 'project.yaml'),
      SAIL_PACKAGE: OWN_PACKAGE,
      RUN_ID: 'FAKE-1-RUN',
      STAGE_OUT: out,
    };
    const child = Bun.spawnSync([join(OWN_PACKAGE, 'workflows', 'groom', 'stages', '08-act', 'run.sh')], {
      cwd: repo.dir,
      env,
    });
    expect([child.exitCode, child.stderr.toString()]).toEqual([0, '']);
    const output = JSON.parse(child.stdout.toString().trim().split('\n').at(-1) ?? 'null');
    expect([output.applied, output.failed]).toEqual([
      ['related FAKE-2 (kept as blocks: FAKE-1 blocks FAKE-2)', 'related FAKE-3'],
      [],
    ]);
    expect(readFileSync(join(out, 'comment.md'), 'utf8')).toContain(
      '- applied: related FAKE-2 (kept as blocks: FAKE-1 blocks FAKE-2)\n- applied: related FAKE-3\n',
    );
    const get = Bun.spawnSync([join(ROOT, 'bin', 'sail'), 'port', 'ticket-source', 'get', 'FAKE-2'], {
      cwd: repo.dir,
      env,
    });
    const after = JSON.parse(get.stdout.toString().trim().split('\n').at(-1) ?? 'null');
    expect(after.prerequisites.map((p: { ticketKey: string }) => p.ticketKey)).toEqual(['FAKE-1']);
  });
}, 60_000);

test("labels bound by role are the ones act puts on and takes off: a routed chore gets the chore's label, and the other routes' come off", async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    const base = {
      description: '',
      state: { type: 'unstarted', name: 'Todo' },
      comments: [],
      links: [],
      attachments: [],
    };
    // A regroomed ticket that carries the renamed factory label and the renamed manual one.
    writeFileSync(
      join(repo.dir, '.sail', 'fake', 'tickets.json'),
      JSON.stringify({
        tickets: [{ ...base, ticketKey: 'FAKE-1', title: 'One', labels: ['groom-web', 'build-web', 'manual-web'] }],
      }),
    );
    mkdirSync(join(repo.home, 'act-out'));
    const out = realpathSync(join(repo.home, 'act-out'));
    const labels = {
      factory: 'build-web',
      groom: 'groom-web',
      chore: 'docs-web',
      hotfix: 'hotfix-web',
      'review-light': 'review-light-web',
      planned: 'planned-web',
      manual: 'manual-web',
      'open-questions': 'open-questions-web',
      groomed: 'groomed-web',
    };
    const verdict = {
      outcome: 'routed',
      apply: [],
      reported: [],
      questions: [],
      plan: null,
      route: { route: 'chore', reason: 'prose only', by: 'jev', yes: 0.9 },
    };
    const inputs: Record<string, string> = {};
    for (const [name, text] of [
      ['INPUT_TICKETKEY', 'FAKE-1'],
      ['INPUT_LABEL', 'groom-web'],
      ['INPUT_REPORT', 'Routed.'],
      ['INPUT_ACTIONS', JSON.stringify(verdict)],
      ['INPUT_LABELS', JSON.stringify(labels)],
    ] as const) {
      inputs[name] = join(out, `${name}.in`);
      writeFileSync(inputs[name], text);
    }
    const env = {
      ...repo.env,
      ...inputs,
      PATH: `${join(ROOT, 'bin')}:${repo.env.PATH ?? ''}`,
      SAIL_BUN: process.execPath,
      SAIL_CONFIG: join(repo.dir, '.sail', 'project.yaml'),
      SAIL_PACKAGE: OWN_PACKAGE,
      RUN_ID: 'FAKE-1-RUN',
      STAGE_OUT: out,
    };
    const child = Bun.spawnSync([join(OWN_PACKAGE, 'workflows', 'groom', 'stages', '08-act', 'run.sh')], {
      cwd: repo.dir,
      env,
    });
    expect([child.exitCode, child.stderr.toString()]).toEqual([0, '']);
    const output = JSON.parse(child.stdout.toString().trim().split('\n').at(-1) ?? 'null');
    expect([output.labelled, output.unlabelled]).toEqual([['docs-web'], true]);
    const get = Bun.spawnSync([join(ROOT, 'bin', 'sail'), 'port', 'ticket-source', 'get', 'FAKE-1'], {
      cwd: repo.dir,
      env,
    });
    const after = JSON.parse(get.stdout.toString().trim().split('\n').at(-1) ?? 'null');
    // The designation label, the factory's and the manual one come off.
    expect(after.labels).toEqual(['docs-web']);
  });
}, 60_000);

/** Runs act on FAKE-1, a ticket in Backlog, with `verdict` and the extra inputs: the step's output and FAKE-1 after it. */
async function actOnBacklog(verdict: object, extra: ReadonlyArray<readonly [string, string]>) {
  let result: { output: { applied: string[]; failed: string[] }; state: { name: string } } | undefined;
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    const ticket = {
      ticketKey: 'FAKE-1',
      title: 'One',
      labels: ['groom'],
      description: '',
      state: { type: 'unstarted', name: 'Backlog' },
      comments: [],
      links: [],
      attachments: [],
    };
    writeFileSync(join(repo.dir, '.sail', 'fake', 'tickets.json'), JSON.stringify({ tickets: [ticket] }));
    mkdirSync(join(repo.home, 'act-out'));
    const out = realpathSync(join(repo.home, 'act-out'));
    const inputs: Record<string, string> = {};
    for (const [name, text] of [
      ['INPUT_TICKETKEY', 'FAKE-1'],
      ['INPUT_LABEL', 'groom'],
      ['INPUT_REPORT', 'Groomed.'],
      ['INPUT_ACTIONS', JSON.stringify(verdict)],
      ...extra,
    ] as const) {
      inputs[name] = join(out, `${name}.in`);
      writeFileSync(inputs[name], text);
    }
    const env = {
      ...repo.env,
      ...inputs,
      PATH: `${join(ROOT, 'bin')}:${repo.env.PATH ?? ''}`,
      SAIL_BUN: process.execPath,
      SAIL_CONFIG: join(repo.dir, '.sail', 'project.yaml'),
      SAIL_PACKAGE: OWN_PACKAGE,
      RUN_ID: 'FAKE-1-RUN',
      STAGE_OUT: out,
    };
    const child = Bun.spawnSync([join(OWN_PACKAGE, 'workflows', 'groom', 'stages', '08-act', 'run.sh')], {
      cwd: repo.dir,
      env,
    });
    expect([child.exitCode, child.stderr.toString()]).toEqual([0, '']);
    const output = JSON.parse(child.stdout.toString().trim().split('\n').at(-1) ?? 'null');
    const get = Bun.spawnSync([join(ROOT, 'bin', 'sail'), 'port', 'ticket-source', 'get', 'FAKE-1'], {
      cwd: repo.dir,
      env,
    });
    const after = JSON.parse(get.stdout.toString().trim().split('\n').at(-1) ?? 'null');
    result = { output, state: after.state };
  });
  if (result === undefined) throw new Error('act did not run');
  return result;
}

const ROUTED = {
  outcome: 'routed',
  apply: [],
  reported: [],
  questions: [],
  plan: null,
  route: { route: 'chore', reason: 'prose only', by: 'jev', yes: 0.9 },
};

test('with moveReady on, a routed ticket in Backlog moves to Todo, and the move is listed as applied', async () => {
  const { output, state } = await actOnBacklog(ROUTED, [['INPUT_MOVEREADY', 'true']]);
  expect(state.name).toBe('Todo');
  expect([output.applied, output.failed]).toEqual([['move Backlog to Todo'], []]);
}, 60_000);

test('with moveReady off, a routed ticket in Backlog stays there', async () => {
  const { output, state } = await actOnBacklog(ROUTED, []);
  expect([state.name, output.applied]).toEqual(['Backlog', []]);
}, 60_000);

test('with moveReady on, a held ticket (groomed, waiting on another) stays in Backlog', async () => {
  const held = { ...ROUTED, outcome: 'groomed', waitsOn: ['FAKE-9'] };
  const { output, state } = await actOnBacklog(held, [['INPUT_MOVEREADY', 'true']]);
  expect([state.name, output.applied]).toEqual(['Backlog', []]);
}, 60_000);

/**
 * Runs act as run SEED, seeded from SRC, on FAKE-1 whose one comment is a report ending with `sail run <by> groomed
 * this ticket.`: the step's output and FAKE-1's comments after it.
 */
async function actSeeded(by: string) {
  let result: { output: { comment: string }; url: string; comments: { body: string }[] } | undefined;
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    const ticket = {
      ticketKey: 'FAKE-1',
      title: 'One',
      labels: ['groom'],
      description: '',
      state: { type: 'unstarted', name: 'Todo' },
      comments: [
        {
          author: 'sail',
          body: `Groomed.\n\nsail run ${by} groomed this ticket.\n`,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      links: [],
      attachments: [],
    };
    writeFileSync(join(repo.dir, '.sail', 'fake', 'tickets.json'), JSON.stringify({ tickets: [ticket] }));
    const runs = join(repo.home, 'runs');
    mkdirSync(join(runs, 'SRC'), { recursive: true });
    writeFileSync(join(runs, 'SRC', 'run.json'), JSON.stringify({ runId: 'SRC' }));
    mkdirSync(join(runs, 'SEED', '10-act', 'call-1', 'out'), { recursive: true });
    writeFileSync(join(runs, 'SEED', 'run.json'), JSON.stringify({ runId: 'SEED', fromRun: 'SRC' }));
    const out = realpathSync(join(runs, 'SEED', '10-act', 'call-1', 'out'));
    const inputs: Record<string, string> = {};
    for (const [name, text] of [
      ['INPUT_TICKETKEY', 'FAKE-1'],
      ['INPUT_LABEL', 'groom'],
      ['INPUT_REPORT', 'Groomed.'],
      ['INPUT_ACTIONS', JSON.stringify(ROUTED)],
    ] as const) {
      inputs[name] = join(repo.home, `${name}.in`);
      writeFileSync(inputs[name], text);
    }
    const env = {
      ...repo.env,
      ...inputs,
      PATH: `${join(ROOT, 'bin')}:${repo.env.PATH ?? ''}`,
      SAIL_BUN: process.execPath,
      SAIL_CONFIG: join(repo.dir, '.sail', 'project.yaml'),
      SAIL_PACKAGE: OWN_PACKAGE,
      RUN_ID: 'SEED',
      STAGE_OUT: out,
    };
    const child = Bun.spawnSync([join(OWN_PACKAGE, 'workflows', 'groom', 'stages', '08-act', 'run.sh')], {
      cwd: repo.dir,
      env,
    });
    expect([child.exitCode, child.stderr.toString()]).toEqual([0, '']);
    const output = JSON.parse(child.stdout.toString().trim().split('\n').at(-1) ?? 'null');
    const get = Bun.spawnSync([join(ROOT, 'bin', 'sail'), 'port', 'ticket-source', 'get', 'FAKE-1'], {
      cwd: repo.dir,
      env,
    });
    const after = JSON.parse(get.stdout.toString().trim().split('\n').at(-1) ?? 'null');
    result = { output, url: after.url, comments: after.comments };
  });
  if (result === undefined) throw new Error('act did not run');
  return result;
}

test("a seeded run posts no second report when the run it was seeded from posted one, and answers the ticket's URL", async () => {
  const { output, url, comments } = await actSeeded('SRC');
  expect(comments.map((each) => each.body.trimEnd().split('\n').at(-1))).toEqual(['sail run SRC groomed this ticket.']);
  expect(output.comment).toBe(url);
}, 60_000);

test('a seeded run still posts its report when only an unrelated run posted one', async () => {
  const { comments } = await actSeeded('OTHER');
  expect(comments.map((each) => each.body.trimEnd().split('\n').at(-1))).toEqual([
    'sail run OTHER groomed this ticket.',
    'sail run SEED groomed this ticket.',
  ]);
}, 60_000);
