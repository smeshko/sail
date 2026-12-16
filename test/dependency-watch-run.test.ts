// sail's own `dependency-watch` workflow, end to end through the CLI on the fakes: `sail run --workflow dependency-watch`
// in a temporary repository that holds a copy of the repository's own `.sail/`. The audit reads the recorded advisories
// and lockfile in `.sail/fake/dependency-watch/`.
import { expect, test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT_OK } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { patchTicket } from './helpers/fixture';
import { onlyRun } from './helpers/groom-fixture';
import { writeOwnSail } from './helpers/own-sail';
import { runCaptured } from './helpers/run-captured';
import { type TempRepo, withTempRepo } from './helpers/temp-repo';

const CROSS_SPAWN = 'GHSA-ghv9-86vm-4v8m';
const MINIMATCH = 'GHSA-g3hv-75wg-m249';

/** A repository with sail's own `.sail/` on the fakes; `seed` changes the copy before it is committed. */
function watchRepo(repo: TempRepo, seed?: (sail: string) => void): string {
  const sail = writeOwnSail(repo);
  seed?.(sail);
  repo.git('add', '.sail');
  if (repo.git('status', '--porcelain').trim() !== '') repo.git('commit', '-q', '-m', 'seed');
  return sail;
}

const watch = (repo: TempRepo) => runCaptured(['run', '--workflow', 'dependency-watch'], repo.dir, { env: repo.env });

const journal = (dir: string) => readJournal(dir).entries;
const keysOf = (dir: string) => journal(dir).map((entry) => entry.key);
interface AuditOutput {
  reached: boolean;
  error: string | null;
  advisories: number;
  ticketed: string[];
  fixes: { package: string; from: string[]; to: string | null }[];
}
const outputOf = (dir: string, key: string) => journal(dir).find((entry) => entry.key === key)?.output as AuditOutput;

const recorded = (sail: string, file: string, text: string) =>
  writeFileSync(join(sail, 'fake', 'dependency-watch', file), text);

test('on the committed seeds audit#1 reports two fixes with the pinned versions as from and no ticketed advisory', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    const ran = await watch(repo);
    expect(ran).toMatchObject({ code: EXIT_OK, stderr: '' });
    const audit = outputOf(onlyRun(repo.dir), 'audit#1');
    expect(audit).toMatchObject({ reached: true, error: null, advisories: 2, ticketed: [] });
    expect(audit.fixes.map((fix) => [fix.package, fix.from, fix.to])).toEqual([
      ['cross-spawn', ['7.0.3'], '7.1.0'],
      ['minimatch', ['9.0.5'], '11.0.1'],
    ]);
  });
}, 120_000);

test('an audit with no advisory ends completed after audit#1', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) => recorded(sail, 'audit.json', '{}'));
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dir = onlyRun(repo.dir);
    expect(keysOf(dir)).toEqual(['intake#1', 'audit#1']);
    expect(outputOf(dir, 'audit#1')).toMatchObject({ reached: true, advisories: 0, fixes: [] });
  });
}, 120_000);

test('a feed that is no advisory report ends completed after audit#1 with reached false', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) => recorded(sail, 'audit.json', 'error: could not reach the registry'));
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dir = onlyRun(repo.dir);
    expect(keysOf(dir)).toEqual(['intake#1', 'audit#1']);
    expect(outputOf(dir, 'audit#1')).toMatchObject({ reached: false, fixes: [] });
    expect(outputOf(dir, 'audit#1').error).toContain('could not reach the registry');
  });
}, 120_000);

test('an advisory a canceled ticket names is listed under ticketed and left out of the fixes', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) =>
      patchTicket(sail, 'FAKE-2', {
        state: { type: 'canceled', name: 'Canceled' },
        description: `Bump it: ${CROSS_SPAWN}.`,
      }),
    );
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const audit = outputOf(onlyRun(repo.dir), 'audit#1');
    expect(audit.ticketed).toEqual([CROSS_SPAWN]);
    expect(audit.fixes.map((fix) => fix.package)).toEqual(['minimatch']);
  });
}, 120_000);

test('with both advisories ticketed the run ends completed after audit#1', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo, (sail) => patchTicket(sail, 'FAKE-2', { description: `${CROSS_SPAWN} and ${MINIMATCH}` }));
    expect((await watch(repo)).code).toBe(EXIT_OK);
    const dir = onlyRun(repo.dir);
    expect(keysOf(dir)).toEqual(['intake#1', 'audit#1']);
    expect(outputOf(dir, 'audit#1').ticketed.sort()).toEqual([CROSS_SPAWN, MINIMATCH].sort());
  });
}, 120_000);

test('sail check finds no problem with dependency-watch: its stages, schemas and ports type-check and name what they call', async () => {
  await withTempRepo(async (repo) => {
    watchRepo(repo);
    const checked = await runCaptured(['check'], repo.dir, { env: repo.env });
    // The other workflows' own findings (a stage that calls `sail port jev` without naming it) are not this one's.
    expect(`${checked.stdout}${checked.stderr}`).not.toContain('dependency-watch');
    expect(checked.stderr).not.toContain('type error');
  });
}, 120_000);
