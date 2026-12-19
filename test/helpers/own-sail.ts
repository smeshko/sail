// sail's own `.sail/` in a temporary repository, every port on its fake, so `sail FAKE-1` and `sail '#7' --workflow
// review` run the committed workflows end to end. A Jev seed adds the fake Jev, which a repository leaves out until it
// has one to ask.
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Ticket } from '../../src/ports/types';
import type { TempRepo } from './temp-repo';

export const OWN_SAIL = join(import.meta.dir, '..', '..', '.sail');
export const OWN_PACKAGE = join(import.meta.dir, '..', '..', 'packages', 'sail-workflows');

let packageCopy: string | undefined;

/**
 * A copy of `packages/sail-workflows/`, made once per process outside the checkout and removed when it exits. A workflow
 * package is a virtual module for the whole process, so every repository a test opens in process names this one copy,
 * and the copy's modules, like a temporary `.sail/`'s, are data to the coverage gate.
 */
export function ownPackageCopy(): string {
  if (packageCopy === undefined) {
    const dir = mkdtempSync(join(tmpdir(), 'sail-own-package-'));
    packageCopy = join(dir, 'sail-workflows');
    cpSync(OWN_PACKAGE, packageCopy, { recursive: true });
    process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  }
  return packageCopy;
}

const FAKE_ADAPTERS = [
  'adapters:',
  '  ticketSource: { use: fake, seed: ./fake/tickets.json }',
  '  codeHost: { use: fake, seed: ./fake/prs.json }',
  '  harness: { use: fake }',
  '  workspace: { use: fake }',
  '',
].join('\n');

/** The Jev seed for `answers`, each a noul: its probability of yes by question name. */
export function nouls(answers: Readonly<Record<string, number>>): object {
  return {
    answers: Object.fromEntries(Object.entries(answers).map(([name, noul]) => [name, { type: 'noul', noul }])),
  };
}

/**
 * Copies the repository's own `.sail/` into `repo`, points its ports at the fakes, commits, and returns the copy. With a
 * `jev` seed the copy has a fake Jev answering from it; without, it has none. `conventions` gives the text of `AGENTS.md`
 * or `CONTEXT.md` in place of its one-line stub. The workflows import sail's workflow package, so the config names it:
 * by default the process's one copy, `ownPackageCopy()`, by its absolute path, since a workflow package is a virtual
 * module for the whole process and a test opening several repositories in process can't have each name its own. With
 * `workflowPackage` true, `packages/sail-workflows/` is copied into the repository and committed, and the config names
 * it there, as sail's own does: for a test that spawns sail, or changes a package file on a branch.
 */
export function writeOwnSail(
  repo: TempRepo,
  options: { jev?: object; conventions?: Readonly<Record<string, string>>; workflowPackage?: boolean } = {},
): string {
  const sail = join(repo.dir, '.sail');
  cpSync(OWN_SAIL, sail, {
    recursive: true,
    filter: (source) => !source.endsWith('sail.d.ts') && !source.endsWith('sail-intakes.d.ts'),
  });
  // Every memory starts empty, so an entry people merge into the real one changes no test.
  for (const name of new Bun.Glob('*.yaml').scanSync({ cwd: join(sail, 'memory') }))
    writeFileSync(join(sail, 'memory', name), 'entries: []\n');
  const config = join(sail, 'project.yaml');
  const text = readFileSync(config, 'utf8');
  const start = text.indexOf('adapters:\n');
  const end = text.indexOf('\nmodels:');
  const jev = options.jev === undefined ? '' : '  jev: { use: fake, seed: ./fake/jev.json }\n';
  const kept = `${text.slice(0, start)}${FAKE_ADAPTERS}${jev}${text.slice(end)}`;
  writeFileSync(
    config,
    options.workflowPackage === true
      ? kept
      : kept.replace(/^(workflowPackage: \{ path: )[^,]+/m, `$1${ownPackageCopy()}`),
  );
  if (options.workflowPackage === true) {
    cpSync(OWN_PACKAGE, join(repo.dir, 'packages', 'sail-workflows'), { recursive: true });
  }
  if (options.jev !== undefined) writeFileSync(join(sail, 'fake', 'jev.json'), JSON.stringify(options.jev));
  // The config's default and the stages' own lists name these two files, so both must exist.
  for (const name of ['AGENTS.md', 'CONTEXT.md'])
    writeFileSync(join(repo.dir, name), options.conventions?.[name] ?? `# ${name}\n`);
  repo.git('add', '.sail', 'AGENTS.md', 'CONTEXT.md', ...(options.workflowPackage === true ? ['packages'] : []));
  repo.git('commit', '-m', 'add sail');
  return sail;
}

/** The ticket as the fake holds it after a run: its state file, or the seed while nothing has changed it. */
export function fakeTicket(repoDir: string, ticketKey: string): Ticket {
  const state = join(repoDir, '.sail-runs', 'fake', 'tickets.json');
  const path = existsSync(state) ? state : join(repoDir, '.sail', 'fake', 'tickets.json');
  const world = JSON.parse(readFileSync(path, 'utf8')) as { tickets: Ticket[] };
  const found = world.tickets.find((ticket) => ticket.ticketKey === ticketKey);
  if (found === undefined) throw new Error(`no ticket ${ticketKey} in ${path}`);
  return found;
}

/** The directory of the repository's only run. */
export function onlyRun(repoDir: string): string {
  const runs = join(repoDir, '.sail-runs');
  const ids = readdirSync(runs).filter((name) => name !== 'fake' && name !== 'queue' && name !== 'watcher');
  if (ids.length !== 1) throw new Error(`expected one run in ${runs}, found ${ids.join(', ')}`);
  return join(runs, ids[0] as string);
}
