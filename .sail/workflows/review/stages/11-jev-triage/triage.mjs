// One Jev request for all findings with cited hunks; the judge owns everything unclear.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const { askNouls, triageRequest, triageAnswers, triageVerdict } = await import(
  join(dirname(process.env.SAIL_CONFIG), 'lib/jev-check.mjs')
);
const { findings } = JSON.parse(readFileSync(process.env.INPUT_FINDINGS, 'utf8'));
const thresholds = JSON.parse(readFileSync(process.env.INPUT_THRESHOLDS, 'utf8'));
const { triageYes, triageNo, triageChoice } = thresholds;
const request = triageRequest(findings, readFileSync(process.env.INPUT_DIFF, 'utf8'));
const { state, asked, questions } = request;
const reply = asked.length
  ? askNouls(questions, state, process.env.STAGE_OUT)
  : { asked: false, note: request.note || 'No finding cites a hunk in the diff.' };
const answers = reply.asked ? triageAnswers(reply.answers, asked) : [];
const decided = [];
const judge = [];
for (const finding of findings) {
  const answer = answers.find((a) => a.id === finding.id);
  const verdict = triageVerdict(finding, answer, thresholds);
  if (verdict)
    decided.push({
      finding: finding.id,
      verdict,
      rationale: `Jev: supported at ${answer.supported} (${answer.supported <= triageNo ? `unsupported through ${triageNo}` : `clear from ${triageYes}`}), ${verdict} at ${answer.confidence} (clear from ${triageChoice}).`,
    });
  else judge.push(finding.id);
}
console.log(
  JSON.stringify({
    asked: reply.asked,
    note: reply.asked ? request.note || 'Jev triaged the cited findings.' : reply.note,
    thresholds: { supported: triageYes, unsupported: triageNo, verdict: triageChoice },
    answers,
    decided,
    judge,
  }),
);
