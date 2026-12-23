// sail's own permission profiles: implement's `builder` writes any path of the repository but .git; `reader` runs no
// command, so neither harness offers its session a shell.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { join } from 'node:path';
import { sessionTools as claudeTools } from '../../src/adapters/claude-code/tool-call';
import { sessionTools as piTools } from '../../src/adapters/pi/tool-call';
import { registerSail } from '../../src/engine/definitions';
import { decideCommand } from '../../src/engine/permissions/commands';
import { checkWrite } from '../../src/engine/permissions/paths';
import type { Permissions } from '../../src/sdk/steps';
import { makeLayout } from '../helpers/permissions';

const layout = makeLayout();
afterAll(() => layout.remove());
let builder: Permissions;
let reader: Permissions;
beforeAll(async () => {
  registerSail();
  const profiles = (await import(
    join(import.meta.dir, '..', '..', 'packages', 'sail-workflows', 'lib', 'permissions.ts')
  )) as {
    builder: Permissions;
    reader: Permissions;
  };
  builder = profiles.builder;
  reader = profiles.reader;
});

const PATHS = [
  'evals/run.py',
  '.vscode/settings.json',
  '.github/workflows/ci.yml',
  '.python-version',
  'pr-body.md',
  'src/a.ts',
];

function allowed(permissions: Permissions, paths: string[]): boolean[] {
  return paths.map((path) => checkWrite([path], permissions, layout.ctx).allow);
}

test('builder writes paths the old hand list missed, and still never .git', () => {
  expect([...allowed(builder, PATHS), ...allowed(builder, ['.git/config', '$STAGE_OUT/a.md'])]).toEqual([
    true,
    true,
    true,
    true,
    true,
    true,
    false,
    true,
  ]);
});

test('a ! glob added to builder denies just the paths it matches', () => {
  const narrowed = { ...builder, write: [...builder.write, '!.github/**'] };
  expect(allowed(narrowed, PATHS)).toEqual([true, true, false, true, true, true]);
});

test('reader runs no command, so neither harness offers a shell, and both still offer the writers', () => {
  expect(reader.commands).toEqual([]);
  expect(reader.deny).toBeUndefined();
  const claude = claudeTools(reader);
  expect(claude.tools).toEqual(['Read', 'Glob', 'Grep', 'Write', 'Edit']);
  expect(claude.disallowedTools).toContain('Bash');
  expect(piTools(reader)).toEqual(['read', 'grep', 'find', 'ls', 'write', 'edit']);
  expect([
    checkWrite(['$STAGE_OUT/a.md'], reader, layout.ctx).allow,
    checkWrite(['src/a.ts'], reader, layout.ctx).allow,
  ]).toEqual([true, false]);
});

test('dependency-watch reach has no shell, and bug-finder find-bugs runs only tests and read-only git', async () => {
  registerSail();
  const root = join(import.meta.dir, '..', '..', '.sail', 'workflows');
  const { reach } = (await import(join(root, 'dependency-watch', 'stages', '04-reach', 'stage.ts'))) as {
    reach: { permissions: Permissions };
  };
  const { findBugsPermissions } = (await import(join(root, 'bug-finder', 'stages', '03-find-bugs', 'stage.ts'))) as {
    findBugsPermissions: Permissions;
  };
  const decide = (permissions: Permissions, command: string) => decideCommand(command, permissions, layout.ctx).allow;
  expect(reach.permissions.commands).toEqual([]);
  expect(decide(reach.permissions, 'bun -e 1')).toBe(false);
  for (const command of [
    'bun -e 1',
    'node -e 1',
    'python3 -c 1',
    'bash -c ls',
    'git update-ref x y',
    'git branch -f a b',
  ]) {
    expect(decide(findBugsPermissions, command)).toBe(false);
  }
  for (const command of ['bun run test test/a.test.ts', 'git log -1', 'git diff HEAD', 'git show HEAD']) {
    expect(decide(findBugsPermissions, command)).toBe(true);
  }
});
