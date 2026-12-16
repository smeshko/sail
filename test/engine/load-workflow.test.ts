import { expect, test } from 'bun:test';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { readConfig } from '../../src/engine/config';
import { type LoadedWorkflow, loadWorkflow } from '../../src/engine/load-workflow';
import { registerWorkflowPackage, resolveWorkflowPackage } from '../../src/engine/workflow-package';
import * as intakes from '../../src/sdk/intakes';
import { copyFixture, edit, withSettings, write } from '../helpers/fixture';
import { copyPackageRepo } from '../helpers/package-repo';
import { withTempRepo } from '../helpers/temp-repo';

const WORKFLOW = 'workflows/ticket-to-pr/workflow.ts';

/** Loads `name` from `sail`, which must not be refused. */
async function loaded(sail: string, name = 'ticket-to-pr'): Promise<LoadedWorkflow> {
  const result = await loadWorkflow(sail, name);
  if ('refused' in result) throw new Error(`refused: ${result.refused}`);
  return result;
}

/** Loads `name` from `sail`, which must be refused, and gives the reason. */
async function refused(sail: string, name = 'ticket-to-pr'): Promise<string> {
  const result = await loadWorkflow(sail, name);
  if (!('refused' in result)) throw new Error(`loaded ${result.name}`);
  return result.refused;
}

/** An intake declared in a file of its own. */
const intakeFile = (name: string) =>
  "import { intake, script, z } from 'sail';\n" +
  'const Key = z.object({ key: z.string() });\n' +
  "const fetch = script('fetch', { run: './fetch.sh', output: Key });\n" +
  `export const own = intake('${name}', { accepts: ['ticket'], output: Key, steps: [fetch] });\n`;

test('ticket-to-pr loads with its private and shared stages, the built-in intake and every file it imports', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    const workflow = await loaded(sail);
    expect(workflow.name).toBe('ticket-to-pr');
    expect(workflow.workflow.kind).toBe('workflow');
    expect(workflow.dir).toBe(join(sail, 'workflows', 'ticket-to-pr'));
    expect(workflow.stages.map((stage) => [stage.definition.name, relative(sail, stage.dir)])).toEqual([
      ['implement', 'stages/implement'],
      ['publish', 'workflows/ticket-to-pr/stages/publish'],
      ['self-review', 'workflows/ticket-to-pr/stages/self-review'],
      ['spec', 'workflows/ticket-to-pr/stages/spec'],
      ['tests', 'stages/tests'],
    ]);
    // The definitions are the objects the workflow imported, found in their own modules' exports.
    const selfReview = workflow.stages.find((stage) => stage.definition.name === 'self-review');
    expect(selfReview?.module.selfReview).toBe(selfReview?.definition);
    expect(workflow.intake).toEqual({ definition: intakes.ticket, module: intakes });
    expect(workflow.intake.definition).toBe(intakes.ticket);
    expect('path' in workflow.intake).toBe(false);
    expect(workflow.files.map((file) => relative(sail, file))).toEqual([
      'stages/implement/stage.ts',
      'stages/tests/stage.ts',
      'workflows/ticket-to-pr/stages/publish/stage.ts',
      'workflows/ticket-to-pr/stages/self-review/stage.ts',
      'workflows/ticket-to-pr/stages/spec/stage.ts',
      'workflows/ticket-to-pr/workflow.ts',
    ]);
    expect([...workflow.modules.keys()]).toEqual(workflow.files);
    expect(workflow.modules.get(join(sail, 'stages', 'tests', 'stage.ts'))?.tests).toBe(
      workflow.stages.find((stage) => stage.definition.name === 'tests')?.definition,
    );
  });
});

test('a file the workflow only imports types from is in its files, and in its modules only if it imports', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    const types = write(
      sail,
      'workflows/ticket-to-pr/types.ts',
      "throw new Error('never run');\nexport type Note = string;\n",
    );
    edit(
      sail,
      WORKFLOW,
      "import { workflow } from 'sail';",
      "import { workflow } from 'sail';\nimport type { Note } from './types';\nexport type Noted = Note;",
    );
    const workflow = await loaded(sail);
    expect(workflow.files).toContain(types);
    expect(workflow.modules.has(types)).toBe(false);
    expect(workflow.modules.size).toBe(workflow.files.length - 1);
  });
});

test.each([['../x'], ['Foo'], ['']])('the name %p is refused before anything is read', async (name) => {
  expect(await refused('/nowhere/.sail', name)).toBe(
    `'${name}' is not a workflow name: lowercase letters, digits and dashes`,
  );
});

test('an unknown workflow is refused, naming the file it looked for', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    expect(await refused(sail, 'nope')).toBe("no workflow 'nope': .sail/workflows/nope/workflow.ts doesn't exist");
  });
});

test.each([
  [
    'throws on import',
    (sail: string) => edit(sail, WORKFLOW, "import { workflow } from 'sail';", "throw new Error('boom');"),
    'boom',
  ],
  [
    'default-exports no workflow',
    (sail: string) => edit(sail, WORKFLOW, 'export default workflow(', 'export const notDefault = workflow('),
    'default-exports no workflow',
  ],
  [
    'declares a name unlike its folder',
    (sail: string) => edit(sail, WORKFLOW, "workflow(\n  'ticket-to-pr',", "workflow(\n  'other',"),
    "declares workflow 'other', but its folder is 'ticket-to-pr'",
  ],
])('a workflow that %s is refused, naming its file', async (_, breakIt, message) => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    breakIt(sail);
    expect(await refused(sail)).toBe(`.sail/${WORKFLOW}: ${message}`);
  });
});

test('a workflow reaching a private and a shared stage both named tests is refused, naming both', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    cpSync(join(sail, 'stages', 'tests'), join(sail, 'workflows', 'ticket-to-pr', 'stages', 'tests'), {
      recursive: true,
    });
    edit(
      sail,
      WORKFLOW,
      "import { workflow } from 'sail';",
      "import { workflow } from 'sail';\nimport { tests as ownTests } from './stages/tests/stage';\nexport const own = ownTests;",
    );
    expect(await refused(sail)).toBe(
      `.sail/${WORKFLOW}: reaches two stages named 'tests': stages/tests/stage.ts and ` +
        'workflows/ticket-to-pr/stages/tests/stage.ts',
    );
  });
});

test('a reached stage with a problem refuses the run, and a problem elsewhere does not', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    // An unrelated workflow that breaks the layout, and one that won't import.
    write(
      sail,
      'workflows/other/workflow.ts',
      "import { spec } from '../ticket-to-pr/stages/spec/stage';\nexport const s = spec;\n",
    );
    write(sail, 'workflows/broken/workflow.ts', "throw new Error('broken');\n");
    expect((await loaded(sail)).stages).toHaveLength(5);
    expect(await refused(sail, 'other')).toBe(
      '.sail/workflows/other/workflow.ts: default-exports no workflow\n' +
        '.sail/workflows/other/workflow.ts: imports workflows/ticket-to-pr/stages/spec/stage.ts, ' +
        'which is private to workflow ticket-to-pr',
    );
  });
});

test('a stage the workflow reaches through a problem file is refused, naming that file', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    edit(sail, 'stages/tests/stage.ts', "script('tests',", "script('unit-tests',");
    expect(await refused(sail)).toBe(
      ".sail/stages/tests/stage.ts: declares stage 'unit-tests', but its folder tests/ says 'tests'",
    );
  });
});

test('a private intake.ts gives the intake with its file, and a shared one with its folder', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    write(sail, 'workflows/ticket-to-pr/intake.ts', intakeFile('ticket-plus'));
    edit(sail, WORKFLOW, "import { ticket } from 'sail/intakes';", "import { own as ticket } from './intake';");
    const privately = await loaded(sail);
    expect(privately.intake.definition.name).toBe('ticket-plus');
    expect(privately.intake.path).toBe(join(sail, 'workflows', 'ticket-to-pr', 'intake.ts'));
    expect(privately.intake.module.own).toBe(privately.intake.definition);
    expect(privately.files).toContain(join(sail, 'workflows', 'ticket-to-pr', 'intake.ts'));
  });
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    write(sail, 'intakes/jira/intake.ts', intakeFile('jira'));
    edit(
      sail,
      WORKFLOW,
      "import { ticket } from 'sail/intakes';",
      "import { own as ticket } from '../../intakes/jira/intake';",
    );
    const shared = await loaded(sail);
    expect(shared.intake.definition.name).toBe('jira');
    expect(shared.intake.path).toBe(join(sail, 'intakes', 'jira'));
  });
});

test('an intake that is neither built in nor exported by an intake.ts the workflow imports is refused', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    edit(
      sail,
      WORKFLOW,
      "import { ticket } from 'sail/intakes';",
      "import { intake } from 'sail';\nimport { TicketInput } from 'sail/intakes';\n" +
        "const ticket = intake('inline', { accepts: ['ticket'], output: TicketInput });",
    );
    expect(await refused(sail)).toBe(
      `.sail/${WORKFLOW}: its intake 'inline' is neither built in nor exported by an intake.ts it imports`,
    );
  });
});

test('a workflow whose imports are gone is refused, naming each file that no longer imports', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    rmSync(join(sail, 'stages'), { recursive: true });
    const lines = (await refused(sail)).split('\n');
    expect(lines.map((line) => line.slice(0, line.indexOf(': ')))).toEqual([
      '.sail/workflows/ticket-to-pr/stages/self-review/stage.ts',
      `.sail/${WORKFLOW}`,
    ]);
    expect(lines[1]).toContain("Cannot find module '../../stages/implement/stage'");
  });
});

test('a workflow whose budget is negative, not a number or holds another field is refused, naming its file, budget and the field', async () => {
  const refusal = (budget: string) =>
    withTempRepo(async (repo) => {
      const sail = copyFixture(repo.dir);
      edit(sail, WORKFLOW, ' version: 1,', ` version: 1, budget: ${budget},`);
      const result = await loadWorkflow(sail, 'ticket-to-pr');
      return 'refused' in result ? result.refused : `loaded ${result.name}`;
    });
  expect([
    await refusal('{ maxUsd: -1 }'),
    await refusal('{ maxMinutes: Number.NaN }'),
    await refusal("{ maxUsd: '5' } as never"),
    await refusal('{ maxTurns: 3 } as never'),
    await refusal('[] as never'),
  ]).toEqual([
    `.sail/${WORKFLOW}: its budget maxUsd must be a number of 0 or more: -1`,
    `.sail/${WORKFLOW}: its budget maxMinutes must be a number of 0 or more: NaN`,
    `.sail/${WORKFLOW}: its budget maxUsd must be a number of 0 or more: "5"`,
    `.sail/${WORKFLOW}: its budget has maxTurns, which no run budget has`,
    `.sail/${WORKFLOW}: its budget must be an object of maxUsd and maxMinutes`,
  ]);
});

const SETTINGS = '.sail/workflows/ticket-to-pr/settings.json';

test('a workflow with a valid settings.json loads with its checked values and the absolute file', async () => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    withSettings(sail);
    const workflow = await loaded(sail);
    expect(workflow.settings).toEqual({ threshold: 0.7 });
    expect(workflow.settingsFile).toBe(join(sail, 'workflows', 'ticket-to-pr', 'settings.json'));
  });
});

test('a workflow with no settings loads without them', async () => {
  await withTempRepo(async (repo) => {
    const workflow = await loaded(copyFixture(repo.dir));
    expect('settings' in workflow || 'settingsFile' in workflow).toBe(false);
  });
});

test.each<[string, (sail: string) => void, string]>([
  [
    'breaks the schema',
    (sail) => withSettings(sail, '{"threshold":2}'),
    `${SETTINGS}: breaks the workflow's settings schema: threshold: `,
  ],
  ['is not JSON', (sail) => withSettings(sail, '{nope'), `${SETTINGS}: not valid JSON`],
  [
    'is missing',
    (sail) => withSettings(sail, null),
    `${SETTINGS}: the workflow declares settings, and this file is missing`,
  ],
  [
    'sits beside a workflow that declares none',
    (sail) => write(sail, 'workflows/ticket-to-pr/settings.json', '{}'),
    `${SETTINGS}: the workflow declares no settings, so nothing reads this file`,
  ],
])('a settings.json that %s refuses the workflow, naming the file', async (_, prepare, reason) => {
  await withTempRepo(async (repo) => {
    const sail = copyFixture(repo.dir);
    prepare(sail);
    expect(await refused(sail)).toStartWith(reason);
  });
});

/** Loads the package fixture's `packaged` workflow, with the package resolved from its project.yaml. */
async function loadPackaged(repoDir: string) {
  const copy = copyPackageRepo(repoDir);
  const config = readConfig(copy.sail);
  if ('issues' in config) throw new Error(JSON.stringify(config.issues));
  const resolved = resolveWorkflowPackage(config, repoDir);
  if ('refused' in resolved) throw new Error(resolved.refused);
  const pkg = resolved.package;
  if (pkg === undefined) throw new Error('no package');
  return {
    ...copy,
    config,
    package: pkg,
    load: () => loadWorkflow(copy.sail, 'packaged', { package: pkg }),
  };
}

test("a workflow importing the package's stage loads with it, whose dir is under the package", async () => {
  await withTempRepo(async (repo) => {
    const fixture = await loadPackaged(repo.dir);
    const result = await fixture.load();
    if ('refused' in result) throw new Error(result.refused);
    expect(result.stages.map((stage) => [stage.definition.name, relative(repo.dir, stage.dir)])).toEqual([
      ['hello', join('..', 'workflow-package', 'stages', 'hello')],
      ['local', join('.sail', 'workflows', 'packaged', 'stages', 'local')],
    ]);
    expect(result.package).toEqual(fixture.package);
  });
});

test('a workflow reaching its own stage and the package stage of one name is refused', async () => {
  await withTempRepo(async (repo) => {
    const fixture = await loadPackaged(repo.dir);
    const own = join(fixture.sail, 'workflows', 'packaged', 'stages', 'hello');
    mkdirSync(own, { recursive: true });
    writeFileSync(
      join(own, 'stage.ts'),
      "import { script, z } from 'sail';\nexport const hello = script('hello', { run: './run.sh', output: z.object({}), exitCodes: { passed: [0], failed: [1] } });\n",
    );
    const workflow = join(fixture.sail, 'workflows', 'packaged', 'workflow.ts');
    writeFileSync(
      workflow,
      `import { hello as own } from './stages/hello/stage';\n${readFileSync(workflow, 'utf8')}\nvoid own;\n`,
    );
    const result = await fixture.load();
    expect(result).toEqual({ refused: expect.stringContaining("reaches two stages named 'hello'") });
  });
});

test("a package file importing a file private to another of the package's workflows is refused", async () => {
  await withTempRepo(async (repo) => {
    const fixture = await loadPackaged(repo.dir);
    const priv = join(fixture.packageDir, 'workflows', 'other', 'helper.ts');
    mkdirSync(dirname(priv), { recursive: true });
    writeFileSync(priv, 'export const x = 1;\n');
    const stage = join(fixture.packageDir, 'stages', 'hello', 'stage.ts');
    writeFileSync(stage, `import '../../workflows/other/helper.ts';\n${readFileSync(stage, 'utf8')}`);
    const result = await fixture.load();
    expect(result).toEqual({
      refused: expect.stringContaining(
        `${fixture.name}/stages/hello/stage.ts: imports workflows/other/helper.ts, which is private to workflow other`,
      ),
    });
  });
});

test('a package that is not given leaves its import unresolved, so the load fails', async () => {
  await withTempRepo(async (repo) => {
    const fixture = await loadPackaged(repo.dir);
    expect(await loadWorkflow(fixture.sail, 'packaged')).toEqual({ refused: expect.stringContaining('workflow.ts') });
  });
});

test('a package whose name this process has registered from another directory is refused, not thrown', async () => {
  await withTempRepo(async (repo) => {
    const fixture = await loadPackaged(repo.dir);
    const other = join(repo.dir, 'other-package');
    cpSync(fixture.packageDir, other, { recursive: true });
    expect(registerWorkflowPackage({ ...fixture.package, dir: other })).toBeUndefined();
    expect(await fixture.load()).toEqual({
      refused: expect.stringContaining(`workflow package '${fixture.name}' is already registered from ${other}`),
    });
  });
});
