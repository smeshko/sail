// sail's own `review` workflow, end to end through the CLI on the fakes: `sail '#7' --workflow review` in a temporary repository that holds a copy of the repository's own `.sail/`, its ports all fake and, where a case seeds one, a fake Jev. The other parts are the `test/sail-review-*-run.test.ts` files, which share `test/helpers/own-review.ts`.
// This part covers Jev's answers and triage, and check-fix's hint: it runs on every fix pass, a clear yes from Jev included, with Jev's answers as its hint, and a regression it reports goes to the next pass. Triage cases show Jev decisions surviving omissions and judge overrides winning. One case is about the tickets it files.
import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readEvents } from '../src/events/consumers/ndjson';
import type { Summary } from '../src/events/summary';
import { seedHarness } from './helpers/fixture';
import { asked, callInput, oneRound, pullRequest, review, seed, setUp } from './helpers/own-review';
import { withTempRepo } from './helpers/temp-repo';

/** The `$STAGE_IN/jev.json` of a call, parsed. */
function jevHint(dir: string, stage: string, call: number): { asked: boolean; answers: { id: string; yes: number }[] } {
  const folder = readdirSync(dir).find((name) => name.replace(/^\d+-/, '') === stage);
  if (folder === undefined) throw new Error(`no ${stage} folder in ${dir}`);
  return JSON.parse(readFileSync(join(dir, folder, `call-${call}`, 'in', 'jev.json'), 'utf8'));
}

test('a review run whose Jev answers 402 names the leak check as incomplete in its comment, and lists the port errors in its summary', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo, { error: { status: 402, detail: 'billing_error' } }, undefined, {
      'doc.md': 'A doc line\n',
    });
    const { dir } = await review(repo);
    const comment = (await pullRequest(repo)).comments.find((body) => body.includes('## sail review')) ?? '';
    expect(comment).toContain('Jev check incomplete (leak-check):');
    expect(comment).toContain('the TypeSafe account has no credits');
    const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as Summary;
    const codes = (key: string) => summary.calls.find((call) => call.key === key)?.portErrors?.map((e) => e.code);
    expect(codes('leak-check#1')).toEqual(['payment_required']);
  });
}, 120_000);

type TriageHint = {
  decided: { finding: string; verdict: string; rationale: string }[];
  answers: { id: string; supported: number; verdict: string; confidence: number }[];
  judge: string[];
};

const choice = (verdict: string) => ({ type: 'choice', choice: verdict, confidence: 0.95 });

test.each([
  ['jev-triage runs before the judge and a clear drop the judge omits stays dropped', false],
  ['a clear fix the judge omits becomes a fix target', false],
  ['the judge overrules a Jev-decided finding', true],
  ["a high finding Jev would drop routes on the judge's verdict", true],
])(
  '%s',
  async (_name, overrule) => {
    await withTempRepo(async (repo) => {
      const baseSeed = seed() as { answers: Record<string, object> };
      for (const [id, supported, verdict] of [
        ['R1', 0.97, 'fix'],
        ['R2', 0.97, 'drop'],
        ['R3', 0.6, 'drop'],
        ['R4', 0.97, 'drop'],
      ] as const) {
        baseSeed.answers[`${id}:supported`] = { type: 'noul', noul: supported };
        baseSeed.answers[`${id}:verdict`] = choice(verdict);
      }
      setUp(repo, baseSeed);
      const sail = join(repo.dir, '.sail');
      const harness = JSON.parse(readFileSync(join(sail, 'fake/harness.json'), 'utf8'));
      harness['review-conventions'][0].output.findings = [
        { severity: 'medium', file: 'src/cli/commands/show.ts', title: '`tot` is a terse name', detail: 'y' },
      ];
      for (const stage of ['review-requirements', 'review-bugs', 'review-conventions']) {
        const answer = harness[stage][0];
        for (const finding of answer.output.findings) finding.file = 'notes.txt:1';
        seedHarness(sail, stage, [answer]);
      }
      const answer = harness.judge[0];
      answer.output.decisions = answer.output.decisions.filter(
        (d: { finding: string }) => d.finding !== 'R4' && (overrule || d.finding !== 'R1'),
      );
      for (const decision of answer.output.decisions) {
        if (decision.finding === 'R1' || decision.finding === 'R3')
          Object.assign(decision, { verdict: 'drop', ticket: null });
      }
      seedHarness(sail, 'judge', [answer]);
      oneRound(repo, overrule ? [] : ['R1']);
      const { code, keys, dir } = await review(repo);
      expect(code).toBe(0);
      expect(keys.slice(keys.indexOf('judge#1') - 1, keys.indexOf('judge#1') + 1)).toEqual(['jev-triage#1', 'judge#1']);
      const triage = callInput(dir, 'judge', 'triage') as TriageHint;
      expect(triage.decided.map((d) => [d.finding, d.verdict])).toEqual([
        ['R1', 'fix'],
        ['R4', 'drop'],
      ]);
      expect(triage.answers).toEqual([
        { id: 'R1', supported: 0.97, verdict: 'fix', confidence: 0.95 },
        { id: 'R2', supported: 0.97, verdict: 'drop', confidence: 0.95 },
        { id: 'R3', supported: 0.6, verdict: 'drop', confidence: 0.95 },
        { id: 'R4', supported: 0.97, verdict: 'drop', confidence: 0.95 },
      ]);
      expect(triage.judge).toEqual(['V1', 'R2', 'R3']);
      expect(triage.decided.every((d) => d.rationale.includes('Jev'))).toBe(true);
      expect(callInput(dir, 'fix', 'findings').findings.map((f: { id: string }) => f.id)).toEqual(
        overrule ? ['V1', 'R2', 'D1'] : ['V1', 'R1', 'R2', 'D1'],
      );
      const decisions = callInput(dir, 'report', 'record').judgement.decisions;
      expect(decisions.find((d: { finding: string }) => d.finding === 'R4')).toEqual({
        finding: 'R4',
        verdict: 'drop',
        rationale: 'Jev: supported at 0.97 (clear from 0.9), drop at 0.95 (clear from 0.9).',
        ticket: null,
      });
      expect(decisions.find((d: { finding: string }) => d.finding === 'R1').verdict).toBe(overrule ? 'drop' : 'fix');
      expect(asked(dir, 'jev-triage#1')).toHaveLength(1);
      expect((await pullRequest(repo)).comments.join('\n')).toContain('R4');
    });
  },
  120_000,
);

test('a leak-check Jev hit reaches the judge as L1', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo, seed({ 'leak-1': 0.97 }));
    const sail = join(repo.dir, '.sail');
    const [answer] = JSON.parse(readFileSync(join(sail, 'fake', 'harness.json'), 'utf8')).judge;
    answer.output.decisions.push({
      finding: 'L1',
      verdict: 'drop',
      rationale: 'The planted line is harmless.',
      ticket: null,
    });
    seedHarness(sail, 'judge', [answer]);
    const { code, dir } = await review(repo);
    expect(code).toBe(0);
    const folder = readdirSync(dir).find((name) => name.endsWith('-judge'));
    const input = JSON.parse(readFileSync(join(dir, folder ?? '', 'call-1', 'in', 'findings.json'), 'utf8'));
    expect(input.findings).toContainEqual(
      expect.objectContaining({ id: 'L1', source: 'leak-check', file: 'notes.txt:1' }),
    );
    const leak = input.findings.find((finding: { id: string }) => finding.id === 'L1');
    expect(`${leak.title}\n${leak.detail}`).not.toContain('a change');
    expect(leak.detail).toContain('0.97');
    expect(leak.detail).toContain('0.65');
    expect(asked(dir, 'leak-check#1')).toHaveLength(1);
  });
}, 120_000);

test('several thousand tracker keys of one prefix reach the judge as one finding', async () => {
  await withTempRepo(async (repo) => {
    const keys = Array.from({ length: 3000 }, (_, i) => `export const k${i} = 'CIR-${i + 1}';\n`).join('');
    setUp(repo, seed(), undefined, { 'keys.ts': keys });
    const sail = join(repo.dir, '.sail');
    const [answer] = JSON.parse(readFileSync(join(sail, 'fake', 'harness.json'), 'utf8')).judge;
    answer.output.decisions.push({ finding: 'L1', verdict: 'drop', rationale: 'A fixture.', ticket: null });
    seedHarness(sail, 'judge', [answer]);
    const { code, dir } = await review(repo);
    expect(code).toBe(0);
    const folder = readdirSync(dir).find((name) => name.endsWith('-judge'));
    const input = JSON.parse(readFileSync(join(dir, folder ?? '', 'call-1', 'in', 'findings.json'), 'utf8'));
    const leaks = input.findings.filter((finding: { source: string }) => finding.source === 'leak-check');
    expect(leaks).toHaveLength(1);
    const [leak] = leaks;
    expect(leak).toMatchObject({
      id: 'L1',
      file: 'keys.ts:1',
      title: 'A tracker key other than ADW: prefix CIR, 3000 occurrences in 1 file',
    });
    expect(leak.detail).toContain('git diff');
    expect(leak.detail).toContain('\\bCIR-\\d+\\b');
    expect(leak.detail.match(/keys\.ts:\d+/g)).toHaveLength(5);
    const comments = (await pullRequest(repo)).comments;
    const title = 'A tracker key other than ADW: prefix CIR, 3000 occurrences in 1 file';
    expect(comments.join('\n').split(title)).toHaveLength(2);
    expect(comments.join('\n')).not.toContain('| L2 ');
  });
}, 120_000);

test('with Jev answering every targeted finding a clear yes, check-fix#1 still runs beside validate#2 with the answers as its hint, and the fix loop ends after one round', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo, seed());
    oneRound(repo);
    const { code, stderr, keys, dir } = await review(repo);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });

    expect(keys).toContain('check-fix#1');
    expect(keys.filter((key) => key.startsWith('fix#'))).toEqual(['fix#1']);
    const at = keys.indexOf('jev-fix#1');
    expect(keys.slice(at - 1, at + 1)).toEqual(['fix#1', 'jev-fix#1']);
    expect(keys).toContain('validate#2');
    expect(jevHint(dir, 'check-fix', 1).answers).toEqual([
      { id: 'V1', yes: 0.99 },
      { id: 'R2', yes: 0.99 },
      { id: 'D1', yes: 0.99 },
    ]);
    expect(asked(dir, 'jev-fix#1')).toHaveLength(1);
    const summary = JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')) as Summary;
    expect(summary.loops?.fix?.iterations).toBe(1);
  });
}, 120_000);

test('with Jev clearing every target, a medium regression check-fix reports goes to fix#2 as F1-1, and a low one does not', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo, seed());
    const sail = join(repo.dir, '.sail');
    const seeds = JSON.parse(readFileSync(join(sail, 'fake', 'harness.json'), 'utf8'));
    const [resolved] = seeds['check-fix'];
    const regressed = structuredClone(resolved);
    regressed.output.findings = [
      { severity: 'medium', file: 'notes.txt', title: 'the fix broke the footer', detail: 'x' },
      { severity: 'low', file: 'notes.txt', title: 'a stray space', detail: 'y' },
    ];
    seedHarness(sail, 'check-fix#1', [regressed]);
    const again = structuredClone(resolved);
    again.output.items.push({ finding: 'F1-1', resolved: true, detail: 'Holds.' });
    seedHarness(sail, 'check-fix#2', [again]);
    const { code, stderr, keys, dir } = await review(repo);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });

    expect(keys.filter((key) => key.startsWith('fix#'))).toEqual(['fix#1', 'fix#2']);
    const folder = readdirSync(dir).find((name) => /^\d+-fix$/.test(name)) ?? '';
    const input = JSON.parse(readFileSync(join(dir, folder, 'call-2', 'in', 'findings.json'), 'utf8'));
    const fresh = input.findings.filter((finding: { id: string }) => finding.id.startsWith('F'));
    expect(fresh).toEqual([
      expect.objectContaining({ id: 'F1-1', source: 'check-fix', title: 'the fix broke the footer' }),
    ]);
  });
}, 120_000);

test.each([
  ['unclear', 0.6],
  ['a no', 0.05],
])(
  'with Jev answering R2 %s, check-fix#1 runs after jev-fix#1 with the answers as its hint',
  async (_name, yes) => {
    await withTempRepo(async (repo) => {
      setUp(repo, seed({ R2: yes }));
      const { code, stderr, keys, dir } = await review(repo);
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' });

      const at = keys.indexOf('jev-fix#1');
      expect(keys.slice(at - 1, at + 1)).toEqual(['fix#1', 'jev-fix#1']);
      expect(keys).toContain('check-fix#1');
      const hint = jevHint(dir, 'check-fix', 1);
      expect(hint.asked).toBe(true);
      expect(hint.answers).toEqual([
        { id: 'V1', yes: 0.99 },
        { id: 'R2', yes },
        { id: 'D1', yes: 0.99 },
      ]);
      expect(asked(dir, 'jev-fix#1')).toHaveLength(1);
    });
  },
  120_000,
);

test('with no adapters.jev, check-fix runs beside validate every round as the fake seeds drive the loop', async () => {
  await withTempRepo(async (repo) => {
    setUp(repo);
    const { code, stderr, keys, dir } = await review(repo);
    expect({ code, stderr }).toEqual({ code: 0, stderr: '' });

    expect(keys.filter((key) => key.startsWith('check-fix#'))).toEqual(['check-fix#1', 'check-fix#2']);
    expect(keys.filter((key) => key.startsWith('jev-fix#'))).toEqual(['jev-fix#1', 'jev-fix#2']);
    expect([jevHint(dir, 'check-fix', 1).asked, jevHint(dir, 'check-fix', 1).answers]).toEqual([false, []]);
    expect(readEvents(dir).filter((event) => event.type === 'jev:asked')).toEqual([]);
  });
}, 120_000);
