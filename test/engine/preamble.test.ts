import { expect, test } from 'bun:test';
import { callPaths } from '../../src/engine/call-dir';
import { preamble } from '../../src/engine/preamble';
import type { StepContext } from '../../src/kinds/index';

const context = (extra: Partial<StepContext> = {}): StepContext => ({
  runId: 'r',
  runDir: '/run',
  stage: 's',
  call: 1,
  try: 1,
  stageDir: '/stage',
  workspace: '/ws',
  root: '/root',
  branch: 'b',
  config: '/run/definition/.sail/project.yaml',
  paths: callPaths('/run', 1, 's', 1),
  inputs: {},
  ...extra,
});

test('a step of a run that names a workflow package gets SAIL_PACKAGE, a path variable, right after SAIL_CONFIG', () => {
  const variables = preamble(context({ workflowPackage: '/run/definition/.sail-package' }));
  const names = variables.map((variable) => variable.name);
  expect(names.slice(names.indexOf('SAIL_CONFIG'), names.indexOf('SAIL_CONFIG') + 2)).toEqual([
    'SAIL_CONFIG',
    'SAIL_PACKAGE',
  ]);
  expect(variables.find((variable) => variable.name === 'SAIL_PACKAGE')).toEqual({
    name: 'SAIL_PACKAGE',
    value: '/run/definition/.sail-package',
    path: true,
  });
});

test('a run that names no workflow package sets no SAIL_PACKAGE', () => {
  expect(preamble(context()).map((variable) => variable.name)).not.toContain('SAIL_PACKAGE');
});
