// sail's own groom jev-worth, jev-questions and jev-settled stages: the requests Jev is asked, the rule that says when
// its answers settle a check, and the stages run as scripts on the fake Jev. The helpers are `packages/sail-workflows/lib/jev-first.mjs`.
import { expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nouls, OWN_PACKAGE, writeOwnSail } from '../helpers/own-sail';
import { type TempRepo, withTempRepo } from '../helpers/temp-repo';

interface Answer {
  id: string;
  yes: number;
}
interface Request {
  state: { ticket: { title: string; description: string }; commits?: string };
  questions: Record<string, { type: string }>;
}
interface Lib {
  WORTH_IDS: string[];
  QUESTIONS_IDS: string[];
  worthRequest(ticket: object, wrapped: object, commits: string): Request;
  questionsRequest(ticket: object, wrapped: object): Request;
  settlesWorth(answers: Answer[], thresholds: { keep: number; stale: number }): boolean;
  settlesQuestions(answers: Answer[], thresholds: { none: number }): boolean;
  askFirst(check: 'worth' | 'questions', options: { ticket: object; thresholds: object; out: string }): Output;
}
const ROOT = join(import.meta.dir, '..', '..');
const lib = (await import(join(ROOT, 'packages', 'sail-workflows', 'lib', 'jev-first.mjs'))) as Lib;

const T = { keep: 0.8, stale: 0.2 };
const worthAnswers = (keep: number, stale: number): Answer[] => [
  { id: 'worth-keep', yes: keep },
  { id: 'worth-stale', yes: stale },
];

test('settlesWorth is true at worth-keep 0.8 with worth-stale 0.2, and false under or over, or with an answer missing', () => {
  expect(lib.settlesWorth(worthAnswers(0.8, 0.2), T)).toBe(true);
  expect(lib.settlesWorth(worthAnswers(0.79, 0.2), T)).toBe(false);
  expect(lib.settlesWorth(worthAnswers(0.8, 0.21), T)).toBe(false);
  expect(lib.settlesWorth([{ id: 'worth-keep', yes: 0.9 }], T)).toBe(false);
  expect(lib.settlesWorth([{ id: 'worth-stale', yes: 0 }], T)).toBe(false);
});

test('settlesQuestions is true at questions-none 0.8 and false at 0.79 or with no answer', () => {
  expect(lib.settlesQuestions([{ id: 'questions-none', yes: 0.8 }], { none: 0.8 })).toBe(true);
  expect(lib.settlesQuestions([{ id: 'questions-none', yes: 0.79 }], { none: 0.8 })).toBe(false);
  expect(lib.settlesQuestions([], { none: 0.8 })).toBe(false);
});

test('worthRequest asks exactly worth-keep and worth-stale as nouls with the title, description and commits in its state', () => {
  const request = lib.worthRequest({}, { title: 'T', description: 'D' }, 'fix a\nfix b');
  expect(Object.keys(request.questions).sort()).toEqual(['worth-keep', 'worth-stale']);
  expect(request.questions['worth-keep']?.type).toBe('noul');
  expect(request.questions['worth-stale']?.type).toBe('noul');
  expect(request.state.ticket).toEqual({ title: 'T', description: 'D' });
  expect(request.state.commits).toBe('fix a\nfix b');
  expect(lib.WORTH_IDS).toEqual(['worth-keep', 'worth-stale']);
});

test('questionsRequest asks exactly questions-none as a noul', () => {
  const request = lib.questionsRequest({}, { title: 'T', description: 'D' });
  expect(Object.keys(request.questions)).toEqual(['questions-none']);
  expect(request.questions['questions-none']?.type).toBe('noul');
  expect(request.state.ticket).toEqual({ title: 'T', description: 'D' });
  expect(request.state.commits).toBeUndefined();
  expect(lib.QUESTIONS_IDS).toEqual(['questions-none']);
});

interface Output {
  asked: boolean;
  note: string;
  thresholds: Record<string, number>;
  answers: Answer[];
  settles: boolean;
}

/** Runs a Jev stage's run.sh in `repo`'s copy of `.sail/` on `ticket`: its exit code, its last stdout line parsed, and its out. */
function runStage(
  repo: TempRepo,
  folder: string,
  ticket: object,
  thresholds: object,
): { code: number; output: Output; out: string } {
  const stageDir = join(repo.dir, '.sail', 'workflows', 'groom', 'stages', folder);
  const out = join(repo.home, `out-${folder}`);
  mkdirSync(out);
  const ticketFile = join(repo.home, 'ticket.json');
  writeFileSync(ticketFile, JSON.stringify(ticket));
  const thresholdsFile = join(repo.home, 'thresholds.json');
  writeFileSync(thresholdsFile, JSON.stringify(thresholds));
  const child = Bun.spawnSync([join(stageDir, 'run.sh')], {
    cwd: repo.dir,
    env: {
      ...repo.env,
      PATH: `${join(ROOT, 'bin')}:${repo.env.PATH ?? ''}`,
      SAIL_BUN: process.execPath,
      SAIL_CONFIG: join(repo.dir, '.sail', 'project.yaml'),
      SAIL_PACKAGE: OWN_PACKAGE,
      INPUT_TICKET: ticketFile,
      INPUT_THRESHOLDS: thresholdsFile,
      STAGE_OUT: out,
    },
  });
  const lines = child.stdout.toString().trim().split('\n');
  return { code: child.exitCode ?? -1, output: JSON.parse(lines.at(-1) ?? 'null'), out };
}

const ticket = { ticketKey: 'FAKE-2', title: 'Add a flag', description: 'Add --x to sail.', comments: [] };
const worthT = { keep: 0.8, stale: 0.2 };
const questionsT = { none: 0.8 };

/** `askFirst` in this process, with a `sail` on the PATH that wraps two passages and answers `jev ask` with `ask`. */
function askWith(check: 'worth' | 'questions', thresholds: object, ask: string, render = `echo '["T","D"]'`) {
  const out = mkdtempSync(join(tmpdir(), 'sail-test-jev-first-'));
  const path = process.env.PATH;
  try {
    writeFileSync(
      join(out, 'sail'),
      `#!/bin/sh\ncase "$*" in\n  *"jev ask"*) ${ask} ;;\n  *) cat >/dev/null; ${render} ;;\nesac\n`,
    );
    chmodSync(join(out, 'sail'), 0o755);
    process.env.PATH = `${out}:${path}`;
    return lib.askFirst(check, { ticket, thresholds, out });
  } finally {
    process.env.PATH = path;
    rmSync(out, { recursive: true, force: true });
  }
}
/** The shell command that prints a Jev answer holding `nouls`. */
const answering = (yes: Record<string, number>) => `echo '${JSON.stringify({ model: 'jev-1', ...nouls(yes) })}'`;

test('askFirst returns the answers with whether they settle the check', () => {
  const asked = { asked: true, note: '' };
  expect(askWith('worth', worthT, answering({ 'worth-keep': 0.9, 'worth-stale': 0.05 }))).toEqual({
    ...asked,
    thresholds: worthT,
    answers: worthAnswers(0.9, 0.05),
    settles: true,
  });
  expect(askWith('questions', questionsT, answering({ 'questions-none': 0.3 }))).toEqual({
    ...asked,
    thresholds: questionsT,
    answers: [{ id: 'questions-none', yes: 0.3 }],
    settles: false,
  });
});

test('askFirst settles nothing and says why when Jev leaves a question out, the port fails or the wrapping fails', () => {
  const none = { asked: false, thresholds: worthT, answers: [], settles: false };
  expect(askWith('worth', worthT, answering({ 'worth-keep': 0.9 }))).toEqual({
    ...none,
    note: 'Jev left worth-stale unanswered',
  });
  expect(askWith('worth', worthT, 'echo down >&2; exit 1')).toEqual({ ...none, note: 'down' });
  const unwrapped = askWith('worth', worthT, 'exit 1', 'echo no-wrap >&2; exit 1');
  expect(unwrapped).toEqual({ ...none, note: expect.stringContaining('no-wrap') });
});

test('the jev-worth stage on a Jev seeded keep 0.9 and stale 0.05 prints asked, settles, both answers and the thresholds', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo, { jev: nouls({ 'worth-keep': 0.9, 'worth-stale': 0.05 }) });
    const { code, output } = runStage(repo, '02-jev-worth', ticket, worthT);
    expect(code).toBe(0);
    expect(output).toEqual({
      asked: true,
      note: '',
      thresholds: worthT,
      answers: worthAnswers(0.9, 0.05),
      settles: true,
    });
  });
}, 60_000);

test('the jev-worth stage with worth-stale seeded 0.5 prints settles false', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo, { jev: nouls({ 'worth-keep': 0.9, 'worth-stale': 0.5 }) });
    const { code, output } = runStage(repo, '02-jev-worth', ticket, worthT);
    expect(code).toBe(0);
    expect(output).toMatchObject({ asked: true, settles: false });
  });
}, 60_000);

test('the jev-questions stage prints settles true seeded 0.9 and false seeded 0.3', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo, { jev: nouls({ 'questions-none': 0.9 }) });
    const yes = runStage(repo, '04-jev-questions', ticket, questionsT);
    expect(yes.code).toBe(0);
    expect(yes.output).toEqual({
      asked: true,
      note: '',
      thresholds: questionsT,
      answers: [{ id: 'questions-none', yes: 0.9 }],
      settles: true,
    });
  });
  await withTempRepo(async (repo) => {
    writeOwnSail(repo, { jev: nouls({ 'questions-none': 0.3 }) });
    expect(runStage(repo, '04-jev-questions', ticket, questionsT).output).toMatchObject({
      asked: true,
      settles: false,
    });
  });
}, 60_000);

test('each stage exits 0 with asked false, a note and settles false with no Jev adapter, and with a Jev answering 503', async () => {
  for (const jev of [undefined, { error: { status: 503, detail: 'down' } }]) {
    await withTempRepo(async (repo) => {
      writeOwnSail(repo, jev === undefined ? {} : { jev });
      for (const [folder, thresholds] of [
        ['02-jev-worth', worthT],
        ['04-jev-questions', questionsT],
      ] as const) {
        const { code, output } = runStage(repo, folder, ticket, thresholds);
        expect(code).toBe(0);
        expect(output.asked).toBe(false);
        expect(output.note).not.toBe('');
        expect(output.settles).toBe(false);
        expect(output.answers).toEqual([]);
        expect(output.thresholds).toEqual(thresholds);
      }
    });
  }
}, 120_000);

test('the jev-worth stage on a 100,000-character description exits 0 and leaves a request under 64,000 bytes', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo, { jev: nouls({ 'worth-keep': 0.9, 'worth-stale': 0.05 }) });
    const { code, output, out } = runStage(
      repo,
      '02-jev-worth',
      { ...ticket, description: 'x'.repeat(100_000) },
      worthT,
    );
    expect(code).toBe(0);
    expect(output.asked).toBe(true);
    expect(statSync(join(out, 'jev-request.json')).size).toBeLessThan(64_000);
    expect(readFileSync(join(out, 'jev-request.json'), 'utf8')).toContain('more characters');
  });
}, 60_000);

interface Jev {
  asked: boolean;
  note: string;
  thresholds: Record<string, number>;
  answers: Answer[];
  settles: boolean;
}
interface Recorded {
  settle: boolean;
  wouldSettle: number;
  settled: number;
  confirmed: number;
  worth: Jev & { settled: boolean; agent: object | null; agreed: boolean | null };
  questions: (Jev & { settled: boolean; agent: object | null; agreed: boolean | null }) | null;
}
type RecordLib = {
  record(input: {
    settle: boolean;
    worth: { jev: Jev; agent: { verdict: string; confidence: number; stale: boolean } | null };
    questions: { jev: Jev; agent: { questions: number } | null } | null;
    confirmed: number;
  }): Recorded;
};
const recorder = lib as unknown as RecordLib;

const jevWorth = (settles: boolean, asked = true): Jev => ({
  asked,
  note: asked ? '' : 'down',
  thresholds: worthT,
  answers: asked ? worthAnswers(settles ? 0.9 : 0.5, 0.05) : [],
  settles,
});
const jevQuestions = (settles: boolean, asked = true): Jev => ({
  asked,
  note: '',
  thresholds: questionsT,
  answers: [{ id: 'questions-none', yes: settles ? 0.9 : 0.3 }],
  settles,
});
const keep = { verdict: 'keep', confidence: 0.7, stale: false };

function worthAgreed(jev: Jev, agent: { verdict: string; confidence: number; stale: boolean } | null) {
  return recorder.record({ settle: false, worth: { jev, agent }, questions: null, confirmed: 0 }).worth.agreed;
}

test('record gives worth.agreed true for a settling Jev and a keep that is not stale, false for a cancel or a stale keep, null otherwise', () => {
  expect(worthAgreed(jevWorth(true), keep)).toBe(true);
  expect(worthAgreed(jevWorth(true), { ...keep, verdict: 'cancel' })).toBe(false);
  expect(worthAgreed(jevWorth(true), { ...keep, stale: true })).toBe(false);
  expect(worthAgreed(jevWorth(false), keep)).toBeNull();
  expect(worthAgreed({ ...jevWorth(true, false), settles: true }, keep)).toBeNull();
  expect(worthAgreed(jevWorth(true), null)).toBeNull();
});

test('record gives questions.agreed true for a settling Jev and no question, false for one, and questions null for null', () => {
  const asked = (questions: number | null) =>
    recorder.record({
      settle: false,
      worth: { jev: jevWorth(true), agent: keep },
      questions: questions === null ? null : { jev: jevQuestions(true), agent: { questions } },
      confirmed: 0,
    }).questions;
  expect(asked(0)?.agreed).toBe(true);
  expect(asked(1)?.agreed).toBe(false);
  expect(asked(null)).toBeNull();
});

test('record counts settled 0 with the setting off and wouldSettle for the checks Jev would settle, and settled 1 per check with it on', () => {
  const both = recorder.record({
    settle: false,
    worth: { jev: jevWorth(true), agent: null },
    questions: { jev: jevQuestions(true), agent: null },
    confirmed: 0,
  });
  expect(both).toMatchObject({ settle: false, wouldSettle: 2, settled: 0 });
  expect(both.worth.settled).toBe(false);
  const one = recorder.record({
    settle: true,
    worth: { jev: jevWorth(true), agent: null },
    questions: { jev: jevQuestions(false), agent: { questions: 1 } },
    confirmed: 1,
  });
  expect(one).toMatchObject({ settle: true, wouldSettle: 1, settled: 1, confirmed: 1 });
  expect(one.worth.settled).toBe(true);
  expect(one.questions?.settled).toBe(false);
  const ran = recorder.record({
    settle: true,
    worth: { jev: jevWorth(true), agent: keep },
    questions: null,
    confirmed: 0,
  });
  expect(ran).toMatchObject({ wouldSettle: 1, settled: 0 });
});

test('the jev-settled stage exits 0 and prints a record that keeps answers and thresholds as given and carries confirmed', async () => {
  await withTempRepo(async (repo) => {
    writeOwnSail(repo);
    const dir = join(repo.dir, '.sail', 'workflows', 'groom', 'stages', '05-jev-settled');
    const inputs = {
      SETTLE: false,
      WORTH: { jev: jevWorth(true), agent: keep },
      QUESTIONS: { jev: jevQuestions(true), agent: { questions: 1 } },
      CONFIRMED: 1,
    };
    const env: Record<string, string> = {};
    for (const [name, content] of Object.entries(inputs)) {
      const path = join(repo.home, `${name}.json`);
      writeFileSync(path, JSON.stringify(content));
      env[`INPUT_${name}`] = path;
    }
    const child = Bun.spawnSync([join(dir, 'run.sh')], {
      cwd: repo.dir,
      env: {
        ...repo.env,
        SAIL_BUN: process.execPath,
        SAIL_CONFIG: join(repo.dir, '.sail', 'project.yaml'),
        SAIL_PACKAGE: OWN_PACKAGE,
        ...env,
      },
    });
    expect(child.exitCode).toBe(0);
    const output = JSON.parse(child.stdout.toString().trim().split('\n').at(-1) ?? 'null') as Recorded;
    expect(output.confirmed).toBe(1);
    expect(output.worth.answers).toEqual(worthAnswers(0.9, 0.05));
    expect(output.worth.thresholds).toEqual(worthT);
    expect(output.worth.agreed).toBe(true);
    expect(output.questions?.answers).toEqual([{ id: 'questions-none', yes: 0.9 }]);
    expect(output.questions?.thresholds).toEqual(questionsT);
    expect(output.questions?.agreed).toBe(false);
  });
}, 60_000);
