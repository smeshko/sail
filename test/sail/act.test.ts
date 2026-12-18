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
    const child = Bun.spawnSync([join(repo.dir, '.sail', 'workflows', 'groom', 'stages', '08-act', 'run.sh')], {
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
