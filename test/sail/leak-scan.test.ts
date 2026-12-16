// The exact leak scan in `.sail/lib/leak-scan.mjs`, run in this process: what the denylist file gives, and which tracker
// keys and terms an added line is hit for. The stages that call it are tested as scripts of their own.
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

interface Denied {
  term: string;
  pattern: RegExp;
}
const { denylist, scanLine } = (await import(join(import.meta.dir, '..', '..', '.sail', 'lib', 'leak-scan.mjs'))) as {
  denylist(): { listed: string; terms: string[]; denied: Denied[] };
  scanLine(
    file: string,
    line: number,
    added: string,
    denied: Denied[],
  ): { file: string; line: number; match: string; kind: string; group: string }[];
};

/** `run` with `$SAIL_HOME` at a folder whose denylist holds `text`, or which has none. */
function withDenylist<T>(text: string | undefined, run: (home: string) => T): T {
  const home = mkdtempSync(join(tmpdir(), 'sail-leak-scan-'));
  const before = process.env.SAIL_HOME;
  try {
    if (text !== undefined) writeFileSync(join(home, 'leak-denylist.txt'), text);
    process.env.SAIL_HOME = home;
    return run(home);
  } finally {
    if (before === undefined) delete process.env.SAIL_HOME;
    else process.env.SAIL_HOME = before;
    rmSync(home, { recursive: true, force: true });
  }
}

test('the denylist is read from SAIL_HOME, without its comments and blank lines, and is empty when there is none', () => {
  withDenylist('# private names\n\n  Blue Heron \nacme.io\n', (home) => {
    const { listed, terms } = denylist();
    expect({ listed, terms }).toEqual({ listed: join(home, 'leak-denylist.txt'), terms: ['Blue Heron', 'acme.io'] });
  });
  withDenylist(undefined, () => expect(denylist()).toMatchObject({ terms: [], denied: [] }));
});

test('with no SAIL_HOME the denylist is the one in ~/.sail', () => {
  const before = process.env.SAIL_HOME;
  delete process.env.SAIL_HOME;
  try {
    expect(denylist().listed).toBe(join(homedir(), '.sail', 'leak-denylist.txt'));
  } finally {
    if (before !== undefined) process.env.SAIL_HOME = before;
  }
});

test('a term hits as a whole word in any case, with its punctuation taken literally', () => {
  withDenylist('Blue Heron\nacme.io\n', () => {
    const { denied } = denylist();
    const matches = (text: string) => scanLine('src/a.ts', 3, text, denied).map((hit) => hit.match);
    expect(matches('ported from blue heron today')).toEqual(['Blue Heron']);
    expect(matches('see https://ACME.io/docs')).toEqual(['acme.io']);
    expect(matches('blue herons, acmeXio and my-acme.io')).toEqual([]);
    expect(scanLine('src/a.ts', 3, 'blue heron', denied)).toEqual([
      { file: 'src/a.ts', line: 3, match: 'Blue Heron', kind: 'denylist', group: 'denylist:Blue Heron' },
    ]);
  });
});

test("a tracker key of another prefix hits outside test/, and sail's own prefixes never do", () => {
  const hits = (file: string, text: string) => scanLine(file, 1, text, []).map((hit) => [hit.match, hit.group]);
  expect(hits('src/a.ts', 'as in OTHER-12 and OTHER-13')).toEqual([
    ['OTHER-12', 'key:OTHER'],
    ['OTHER-13', 'key:OTHER'],
  ]);
  expect(hits('src/a.ts', 'ADW-1, ADR-0003, UTF-8, TASK-001, FAKE-2')).toEqual([]);
  expect(hits('test/a.test.ts', 'OTHER-12')).toEqual([]);
});
