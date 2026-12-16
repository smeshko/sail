// The machine-wide usage-limit hold: the harness key of a suspended call, the keys a workflow reaches, and the hold and
// release records under `<machine dir>/holds/`.
import { expect, test } from 'bun:test';
import type { ProjectConfig } from '../../src/engine/config';
import type { LoadedWorkflow } from '../../src/engine/load-workflow';
import type { RunHeader } from '../../src/engine/run-header';
import { agent, intake, type StageDefinition, stage, type Workflow, z } from '../../src/sdk/index';
import * as intakes from '../../src/sdk/intakes';
import { aliasKeysOf, harnessKeyOf, harnessKeysOf } from '../../src/watch/holds';

const adapter = (use: string) => ({ use, origin: 'builtin' });
const header = {
  adapters: {
    ticketSource: adapter('fake'),
    codeHost: adapter('fake'),
    harness: adapter('claude-code'),
    workspace: adapter('fake'),
    harnesses: { codex: adapter('pi'), copilot: adapter('pi') },
  },
  intake: { name: 'ticket', origin: 'builtin' },
  stages: {
    spec: { kind: 'agent', origin: 'repo:spec', model: 'claude-opus-5-5' },
    review: {
      origin: 'repo:review',
      steps: [
        { step: 'draft', kind: 'agent', model: 'claude-opus-5-5' },
        { step: 'judge', kind: 'agent', model: 'openai-codex/gpt-5', harness: 'codex' },
      ],
    },
    brief: { kind: 'agent', origin: 'repo:brief', model: 'openai-codex/gpt-5', harness: 'codex' },
    gem: { kind: 'agent', origin: 'repo:gem', model: 'github-copilot/gemini-4-neon', harness: 'copilot' },
  },
} as unknown as Pick<RunHeader, 'adapters' | 'intake' | 'stages'>;

test('a flat stage on the default harness has that harness as its key', () => {
  expect(harnessKeyOf(header, 'spec#1')).toBe('claude-code');
});

test('a step of a multi-step stage on a named pi harness has pi and its model provider as its key', () => {
  expect(harnessKeyOf(header, 'review#2/judge')).toBe('pi:openai-codex');
  expect(harnessKeyOf(header, 'review#2/draft')).toBe('claude-code');
});

test('a flat stage on a named pi harness has pi and its model provider as its key', () => {
  expect(harnessKeyOf(header, 'brief#1')).toBe('pi:openai-codex');
});

test('a stage on a github-copilot model has the key pi:github-copilot', () => {
  expect(harnessKeyOf(header, 'gem#1')).toBe('pi:github-copilot');
});

test('an intake call reads the intake entry, which has no model and so the default harness', () => {
  expect(harnessKeyOf(header, 'intake#1')).toBe('claude-code');
});

test('a call whose stage the roster lacks, or no call at all, falls back to the default harness', () => {
  expect(harnessKeyOf(header, 'gone#1')).toBe('claude-code');
  expect(harnessKeyOf(header, undefined)).toBe('claude-code');
});

const Out = z.object({ ok: z.boolean() });
const permissions = { read: ['**'], write: ['$STAGE_OUT/**'], commands: [] };
const budget = { maxTurns: 10, maxUsd: 1, maxMinutes: 5 };
const agentOf = (name: string, model?: string) =>
  agent(name, { prompt: './p.md', output: Out, permissions, budget, ...(model === undefined ? {} : { model }) });

const config = {
  name: 'unit',
  sail: '*',
  adapters: {
    ticketSource: { use: 'fake' },
    codeHost: { use: 'fake' },
    harness: { use: 'claude-code' },
    workspace: { use: 'fake' },
    harnesses: { codex: { use: 'pi' }, copilot: { use: 'pi' }, second: { use: 'fake', account: 'second' } },
  },
  models: {
    default: 'claude-opus-5-5',
    deep: { harness: 'codex', model: 'openai-codex/gpt-5' },
    gem: { harness: 'copilot', model: 'github-copilot/gemini-4-neon' },
    safe: { model: 'claude-opus-5-5', backups: [{ harness: 'second', model: 'backup-model' }, 'claude-opus-5-5'] },
  },
  budgets: {},
} as ProjectConfig;

function loadedOf(definitions: StageDefinition[], own?: LoadedWorkflow['intake']): LoadedWorkflow {
  return {
    name: 'unit',
    workflow: {} as Workflow,
    dir: '/r/.sail/workflows/unit',
    files: [],
    modules: new Map(),
    stages: definitions.map((definition) => ({ definition, dir: `/r/.sail/stages/${definition.name}`, module: {} })),
    intake: own ?? { definition: intakes.ticket, module: { ...intakes } },
  };
}

test('harnessKeysOf lists each key the agent steps reach once, sorted', () => {
  const own: LoadedWorkflow['intake'] = {
    definition: intake('brief', { accepts: ['ticket'], output: Out, steps: [agentOf('brief', 'deep')] }),
    module: {},
  };
  const loaded = loadedOf([agentOf('a'), agentOf('b', 'deep'), agentOf('c')], own);
  expect(harnessKeysOf(loaded, config)).toEqual(['claude-code', 'pi:openai-codex']);
  expect(harnessKeysOf(loadedOf([agentOf('b', 'deep')]), config)).toEqual(['pi:openai-codex']);
  expect(
    harnessKeysOf(loadedOf([stage('s', { output: Out, steps: [agentOf('x', 'deep'), agentOf('y', 'deep')] })]), config),
  ).toEqual(['pi:openai-codex']);
});

test('aliasKeysOf gives each agent step its alias targets in order, a repeated target once, the lists distinct and sorted', () => {
  const loaded = loadedOf([agentOf('a'), agentOf('b', 'safe'), agentOf('c', 'safe'), agentOf('d', 'deep')]);
  const opus = { key: 'claude-code', model: 'claude-opus-5-5' };
  expect(aliasKeysOf(loaded, config)).toEqual([
    [opus],
    [opus, { key: 'fake:second', model: 'backup-model' }],
    [{ key: 'pi:openai-codex', model: 'openai-codex/gpt-5' }],
  ]);
  expect(aliasKeysOf(loadedOf([agentOf('a')]), config)).toEqual([[opus]]);
});

test('two models of one harness in an alias are two targets', () => {
  const twin = {
    ...config,
    models: { ...config.models, twin: { model: 'claude-opus-5-5', backups: ['claude-sonnet-5'] } },
  };
  expect(aliasKeysOf(loadedOf([agentOf('t', 'twin')]), twin as ProjectConfig)).toEqual([
    [
      { key: 'claude-code', model: 'claude-opus-5-5' },
      { key: 'claude-code', model: 'claude-sonnet-5' },
    ],
  ]);
});

test('harnessKeysOf includes the keys of an alias backups, and is aliasKeysOf flattened', () => {
  expect(harnessKeysOf(loadedOf([agentOf('b', 'safe')]), config)).toEqual(['claude-code', 'fake:second']);
});

test('an alias on a github-copilot model reaches pi:github-copilot and not pi:openai-codex', () => {
  expect(harnessKeysOf(loadedOf([agentOf('g', 'gem')]), config)).toEqual(['pi:github-copilot']);
});
