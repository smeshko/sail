// sail's own workflow package (ADW-690): `.sail/project.yaml` names `packages/sail-workflows`, a run of sail's own
// `.sail/` records it, a `.sail/` file imports it, and a step sees `SAIL_PACKAGE`. The run is a spawned `sail`, since the
// package is a virtual module for the whole process.
import { expect, test } from 'bun:test';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readConfig } from '../../../src/engine/config';
import { resolveWorkflowPackage } from '../../../src/engine/workflow-package';
import { onlyRun, writeOwnSail } from '../../helpers/own-sail';
import { withTempRepo } from '../../helpers/temp-repo';

const ROOT = join(import.meta.dir, '..', '..', '..');
const SAIL = join(ROOT, 'src', 'cli', 'main.ts');

test("sail's own config names packages/sail-workflows, which resolves against the repository to sail-workflows at 1.6.0", () => {
  const config = readConfig(join(ROOT, '.sail'));
  if ('issues' in config) throw new Error(JSON.stringify(config.issues));
  expect(config.workflowPackage).toEqual({ path: 'packages/sail-workflows', version: '1.6.0' });
  expect(resolveWorkflowPackage(config, ROOT)).toEqual({
    package: { name: 'sail-workflows', version: '1.6.0', dir: join(ROOT, 'packages', 'sail-workflows') },
  });
});

test("a run of sail's own .sail/ records the package, imports builderSettings from it and sees SAIL_PACKAGE", async () => {
  await withTempRepo(async (repo) => {
    const sail = writeOwnSail(repo, { workflowPackage: true });
    const dir = join(sail, 'workflows', 'package-probe');
    mkdirSync(join(dir, 'stages', 'probe'), { recursive: true });
    writeFileSync(
      join(dir, 'workflow.ts'),
      `import { workflow } from 'sail';
import { ticket } from 'sail/intakes';
import { builderSettings } from 'sail-workflows/lib/builder.ts';
import { probe } from './stages/probe/stage';

export default workflow('package-probe', { intake: ticket, version: 1 }, async (run) => {
  const found = await run.stage(probe, { conventions: builderSettings().conventions });
  if (found.outcome === 'failed') return run.fail('probe failed');
  return found.output;
});
`,
    );
    writeFileSync(
      join(dir, 'stages', 'probe', 'stage.ts'),
      `import { script, value, z } from 'sail';

export const probe = script('probe', {
  run: './run.sh',
  consumes: { conventions: value(z.string()) },
  output: z.object({ package: z.string(), conventions: z.string() }),
  exitCodes: { passed: [0], failed: [1] },
});
`,
    );
    writeFileSync(
      join(dir, 'stages', 'probe', 'run.sh'),
      '#!/usr/bin/env bash\nset -euo pipefail\nprintf \'{"package":"%s","conventions":"%s"}\\n\' "$SAIL_PACKAGE" "$(cat "$INPUT_CONVENTIONS")"\n',
      { mode: 0o755 },
    );
    repo.git('add', '.sail');
    repo.git('commit', '-m', 'add probe');
    const spawned = Bun.spawnSync(['bun', SAIL, 'FAKE-1', '--workflow', 'package-probe'], {
      cwd: repo.dir,
      env: repo.env,
    });
    expect({ code: spawned.exitCode, stderr: spawned.stderr.toString() }).toEqual({ code: 0, stderr: '' });
    const runDir = onlyRun(repo.dir);
    const header = JSON.parse(readFileSync(join(runDir, 'run.json'), 'utf8'));
    expect(header.workflowPackage).toEqual({ name: 'sail-workflows', version: '1.6.0' });
    const result = JSON.parse(readFileSync(join(runDir, '01-probe', 'call-1', 'result.json'), 'utf8'));
    expect(result.output).toEqual({ package: join(runDir, 'definition', '.sail-package'), conventions: 'AGENTS.md' });
  });
});
