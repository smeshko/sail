// The validate stage's helpers, in-process: the factory reads a validation through them to decide what a pass ends with.
import { describe, expect, test } from 'bun:test';
import { registerSail } from '../../src/engine/definitions';

// The stage imports `sail`, which the engine registers as a module before it loads a definition.
registerSail();
const { redTests, timedOutAlone } = await import('../../packages/sail-workflows/stages/validate/stage');

type Verdict = 'change' | 'flaky' | 'base';

const validation = (
  verify: { timedOut?: boolean; failures?: { test: string; file: string; verdict: Verdict }[] },
  uncommitted: string[] = [],
) => ({
  ok: false,
  uncommitted,
  verify: { ok: false, exitCode: -1, tail: '', ...verify },
});

describe('timedOutAlone', () => {
  test('a timed-out gate with no failure and nothing uncommitted is a timeout alone', () => {
    expect(timedOutAlone(validation({ timedOut: true }))).toBe(true);
  });

  test('flaky and base failures before the stop leave it a timeout alone', () => {
    const failures = [
      { test: 'a', file: 'test/a.test.ts', verdict: 'flaky' as const },
      { test: 'b', file: 'test/b.test.ts', verdict: 'base' as const },
    ];
    expect(timedOutAlone(validation({ timedOut: true, failures }))).toBe(true);
  });

  test("a failure judged the change's, an uncommitted path, or a gate that ended by itself is not", () => {
    const change = [{ test: 'c', file: 'test/c.test.ts', verdict: 'change' as const }];
    expect(timedOutAlone(validation({ timedOut: true, failures: change }))).toBe(false);
    expect(timedOutAlone(validation({ timedOut: true }, ['src/x.ts']))).toBe(false);
    expect(timedOutAlone(validation({ timedOut: false }))).toBe(false);
    expect(timedOutAlone(validation({}))).toBe(false);
  });
});

test('redTests names only the failures that fail on the base too, file then test', () => {
  const failures = [
    { test: 'one', file: 'test/a.test.ts', verdict: 'base' as const },
    { test: 'two', file: 'test/b.test.ts', verdict: 'flaky' as const },
    { test: 'three', file: 'test/c.test.ts', verdict: 'base' as const },
  ];
  expect(redTests(validation({ failures }))).toBe('test/a.test.ts: one; test/c.test.ts: three');
  expect(redTests(validation({}))).toBe('');
});
