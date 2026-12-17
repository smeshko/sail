// What a workflow's declared `conventions` must be: well-formed paths to regular files inside the repository (ADW-694).
import { expect, test } from 'bun:test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { declaredConventionsProblems } from '../../src/engine/workflow-conventions';
import { withTempRepo } from '../helpers/temp-repo';

const problemsOf = (root: string, conventions: readonly string[] | undefined) =>
  declaredConventionsProblems(root, { name: 'flow', ...(conventions === undefined ? {} : { conventions }) });

test('a declared convention that is a regular file inside the root has no problem, and a workflow declaring none has none', async () => {
  await withTempRepo(async (repo) => {
    mkdirSync(join(repo.dir, 'docs'));
    writeFileSync(join(repo.dir, 'docs', 'STYLE.md'), 'style\n');
    expect([problemsOf(repo.dir, ['docs/STYLE.md']), problemsOf(repo.dir, undefined)]).toEqual([[], []]);
  });
});

test('a missing, a directory, an absolute, an empty and a duplicate path each give their line, and a symlink out of the root is outside', async () => {
  await withTempRepo(async (repo) => {
    const outside = join(repo.dir, 'outside.md');
    writeFileSync(outside, 'x\n');
    mkdirSync(join(repo.dir, 'inside'));
    writeFileSync(join(repo.dir, 'a.md'), 'a\n');
    mkdirSync(join(repo.dir, 'root'));
    writeFileSync(join(repo.dir, 'root', 'a.md'), 'a\n');
    symlinkSync(outside, join(repo.dir, 'root', 'link.md'));
    mkdirSync(join(repo.dir, 'root', 'docs'));
    const root = join(repo.dir, 'root');
    expect({
      missing: problemsOf(root, ['nope.md']),
      directory: problemsOf(root, ['docs']),
      link: problemsOf(root, ['link.md']),
      absolute: problemsOf(root, [outside]),
      empty: problemsOf(root, ['']),
      twice: problemsOf(root, ['a.md', 'a.md']),
    }).toEqual({
      missing: ["workflow 'flow' declares convention nope.md, which doesn't exist"],
      directory: ["workflow 'flow' declares convention docs, which is not a regular file"],
      link: ["workflow 'flow' declares convention link.md, which is outside the repository"],
      absolute: [`workflow 'flow' declares conventions must be paths inside the repository: '${outside}' is absolute`],
      empty: ["workflow 'flow' declares conventions must be paths inside the repository: '' is empty"],
      twice: ["workflow 'flow' declares conventions names 'a.md' twice"],
    });
  });
});
