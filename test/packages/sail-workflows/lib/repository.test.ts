// What the package's scripts read of a repository that is not sail (ADW-699): lib/repository.mjs's guard lists and the
// values a builder binds, each with sail's own when the repository gives none, and the rule a leak finding states.
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { leakRule } from '../../../../packages/sail-workflows/lib/review/leak-rule';
import { OWN_PACKAGE, OWN_SAIL } from '../../../helpers/own-sail';
import { withTempRepo } from '../../../helpers/temp-repo';

// biome-ignore lint/suspicious/noExplicitAny: the library is plain JavaScript, with no declarations
type Fn = (...args: any[]) => any;
const repository = (await import(join(OWN_PACKAGE, 'lib', 'repository.mjs'))) as {
  gateFiles: (config: string) => Promise<{ isGateFile(path: string): boolean; GUARD_CODE_DIRS: string[] }>;
  needsHuman: Fn;
  renamedLabels: Fn;
  shipExcluded: Fn;
  baseBranch: Fn;
};

const BOUND = ['INPUT_NEEDSHUMAN', 'INPUT_LABELROLES', 'INPUT_SHIPEXCLUDED', 'INPUT_BASEBRANCH'];
afterEach(() => {
  for (const name of BOUND) delete process.env[name];
});

test("gateFiles() reads the repository's .sail/lib/gate-files.mjs, and a repository without one has no gate file", async () => {
  const own = await repository.gateFiles(join(OWN_SAIL, 'project.yaml'));
  expect(own.isGateFile('.github/workflows/verify.yml')).toBe(true);
  expect(own.GUARD_CODE_DIRS.length).toBeGreaterThan(0);
  await withTempRepo(async (repo) => {
    mkdirSync(join(repo.dir, '.sail'));
    const none = await repository.gateFiles(join(repo.dir, '.sail', 'project.yaml'));
    expect(none.isGateFile('.github/workflows/verify.yml')).toBe(false);
    expect(none.GUARD_CODE_DIRS).toEqual([]);
  });
});

test("each bound value is read from its INPUT_ file, and sail's own stands in when none is bound", async () => {
  expect(repository.needsHuman()).toBe('needs-human');
  expect(repository.renamedLabels()).toEqual({});
  expect(repository.shipExcluded(['sail'])).toEqual(['sail']);
  expect(repository.baseBranch()).toBe('staging');
  await withTempRepo(async (repo) => {
    const put = (name: string, text: string) => {
      const file = join(repo.home, name);
      writeFileSync(file, text);
      process.env[`INPUT_${name.toUpperCase()}`] = file;
    };
    put('needsHuman', 'needs-human-app');
    put('labelRoles', JSON.stringify({ groom: 'groom-app' }));
    put('shipExcluded', JSON.stringify([{ path: 'db/', why: 'no change to the schema' }]));
    put('baseBranch', 'main\n');
    expect(repository.needsHuman()).toBe('needs-human-app');
    expect(repository.renamedLabels()).toEqual({ groom: 'groom-app' });
    expect(repository.shipExcluded(['sail'])).toEqual([{ path: 'db/', why: 'no change to the schema' }]);
    expect(repository.baseBranch()).toBe('main');
  });
});

test("a leak finding's rule names sail's tracker by default, the repository's prefix when given, and no tracker for null", () => {
  expect(leakRule('ADW')).toBe('Committed text names only sail and its ADW-<n> issues.');
  expect(leakRule('APP')).toBe("Committed text names only this repository's own APP-<n> tickets.");
  expect(leakRule(null)).toBe('Committed text names no other project.');
});
