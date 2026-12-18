// The replay set's catch entries: for each Jev threshold of the review's settings.json, one hand-built entry that records
// a catch at the current value. With the fake Jev answering as the entry's expected.json records, the replay of that
// entry agrees under the current settings and differs once its threshold is loosened.
import { describe, expect, test } from 'bun:test';
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { replaySet } from '../../scripts/replay-set';
import { OWN_PACKAGE, writeOwnSail } from '../helpers/own-sail';
import { withTempRepo } from '../helpers/temp-repo';

const ROOT = join(import.meta.dir, '..', '..');
const SETTINGS = join(ROOT, '.sail', 'workflows', 'review', 'settings.json');

interface Catch {
  id: string;
  key: string;
  loose: number;
}
/** The entry that guards each key of review's settings.json, and the value of that key that loosens it most. */
const CATCHES: Catch[] = [
  { id: 'synthetic-leak-check-1', key: 'leakYes', loose: 1 },
  { id: 'synthetic-jev-fix-1', key: 'clearYes', loose: 0 },
  { id: 'synthetic-jev-triage-1', key: 'triageYes', loose: 0 },
  { id: 'synthetic-jev-triage-2', key: 'triageChoice', loose: 0 },
  { id: 'synthetic-jev-triage-3', key: 'triageNo', loose: 1 },
];

const readJson = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

/** The fake Jev's seed that makes Jev answer as the entry's expected.json records. */
function seedFor(id: string): object {
  const { output } = readJson(join(ROOT, '.sail', 'replay', id, 'expected.json'));
  const answers: Record<string, object> = {};
  if (id.includes('leak-check')) {
    for (const [i, hit] of (output.hits as { yes: number }[]).entries())
      answers[`leak-${i + 1}`] = { type: 'noul', noul: hit.yes };
  } else if (id.includes('jev-fix')) {
    for (const { id: finding, yes } of output.answers as { id: string; yes: number }[])
      answers[finding] = { type: 'noul', noul: yes };
  } else {
    const options = ['fix', 'ticket', 'drop'];
    for (const a of output.answers as { id: string; supported: number; verdict: string; confidence: number }[]) {
      answers[`${a.id}:supported`] = { type: 'noul', noul: a.supported };
      const rest = (1 - a.confidence) / 2;
      answers[`${a.id}:verdict`] = {
        type: 'choice',
        choice: a.verdict,
        confidence: a.confidence,
        probabilities: Object.fromEntries(
          options.map((option) => [option, option === a.verdict ? a.confidence : rest]),
        ),
      };
    }
  }
  return { answers };
}

describe('a catch entry agrees at the current settings and differs once its threshold is loosened', () => {
  test.each(CATCHES)(
    '$id guards $key',
    async ({ id, key, loose }) => {
      await withTempRepo(async (repo) => {
        const sail = writeOwnSail(repo, { jev: seedFor(id) });
        // The entries name their stage by origin under the repository root; the config keeps the process's one package copy.
        cpSync(OWN_PACKAGE, join(repo.dir, 'packages', 'sail-workflows'), { recursive: true });
        const set = join(sail, 'replay');
        for (const name of readdirSync(set))
          if (name !== id && name !== 'cap.json') rmSync(join(set, name), { recursive: true });
        const entryFile = join(set, id, 'entry.json');
        writeFileSync(entryFile, JSON.stringify({ ...readJson(entryFile), commit: repo.git('rev-parse', 'HEAD') }));
        const run = async () => {
          const lines: string[] = [];
          const code = await replaySet({
            cwd: repo.dir,
            trials: 1,
            env: repo.env,
            stdout: (text) => lines.push(...text.split('\n').filter((line) => line !== '')),
            stderr: () => undefined,
          });
          return { code, lines };
        };

        const current = await run();
        expect(current.lines).toContain(`${id} passed $0.0000 agrees`);
        expect(current.lines).toContain('agreement 1/1 (100%)');
        expect(current.code).toBe(0);

        const settings = join(sail, 'workflows', 'review', 'settings.json');
        writeFileSync(settings, JSON.stringify({ ...readJson(settings), [key]: loose }));
        const loosened = await run();
        expect(loosened.lines).toContain(`${id} passed $0.0000 differs`);
        expect(loosened.lines).toContain('agreement 0/1 (0%)');
      });
    },
    120_000,
  );
});

test('each synthetic entry has a one-line why', () => {
  const set = join(ROOT, '.sail', 'replay');
  const ids = readdirSync(set).filter((name) => name.startsWith('synthetic-'));
  expect(ids.length).toBeGreaterThanOrEqual(CATCHES.length);
  for (const id of ids) {
    const { why } = readJson(join(set, id, 'entry.json'));
    expect(typeof why).toBe('string');
    expect(why.trim()).not.toBe('');
    expect(why).not.toContain('\n');
  }
});

test("every key of review's settings.json has a catch entry", () => {
  expect(Object.keys(readJson(SETTINGS)).sort()).toEqual(CATCHES.map((row) => row.key).sort());
  for (const { id } of CATCHES) expect(existsSync(join(ROOT, '.sail', 'replay', id, 'entry.json'))).toBe(true);
});
