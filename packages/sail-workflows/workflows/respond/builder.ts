// respond: a pull request labelled `respond` in, answered out. A person comments on the pull request (in its conversation,
// on lines of the change, or in a review that asks for changes), then puts `respond` on. `asks` reads what people asked
// since sail last answered, one finding each, and the review's own fix loop takes them: fix, then check-fix beside a
// fresh validation, up to three passes, ending early when a pass changes nothing and leaves the same open. The fixes are
// pushed, and `reply` answers each ask, records where it left off, and swaps `respond` for `reviewed`, or for
// needs-human with something open. A person merges. With nothing to answer it replies so and swaps the label back.
// A comment is untrusted input: `people` names the logins whose comments are asks, everyone's when left out. Give it
// on a repository anyone may comment on.
import { workflow, z } from 'sail';
import { pr } from 'sail/intakes';
import { type BuilderArguments, builderRun, builderSettings, workflowConventions } from '../../lib/builder';
import { FixFeedback, type NumberedFinding } from '../../lib/review/schemas';
import { checkFix } from '../../stages/check-fix/stage';
import { fix } from '../../stages/fix/stage';
import { handOver } from '../../stages/hand-over/stage';
import { jevFix } from '../../stages/jev-fix/stage';
import { push } from '../../stages/push/stage';
import { requirements } from '../../stages/requirements/stage';
import { redTests, validate } from '../../stages/validate/stage';
import { asks } from './stages/00-asks/stage';
import { reply } from './stages/06-reply/stage';

/** The most fix passes one run makes. */
const FIX_PASSES = 3;

/** respond's numbers, `settings.json` beside its workflow: the probability of yes at which Jev's answer is a clear yes, a hint for check-fix. */
export const Settings = z.object({ clearYes: z.number().min(0).max(1) }).strict();

export interface RespondArguments extends BuilderArguments {
  /** The logins whose comments are asks. Everyone's when left out: give it where anyone may comment. */
  readonly people?: readonly string[];
}

/** The respond workflow for a repository's arguments: its designation label is the `respond` label. */
export function respond(args: RespondArguments = {}) {
  const settings = builderSettings(args);
  const LABEL = settings.labels.respond;
  const REVIEWED = settings.label('reviewed');
  return workflow(
    'respond',
    {
      intake: pr,
      version: 1,
      settings: Settings,
      watch: { every: '5m', label: LABEL },
      maxConcurrentRuns: 2,
      description: "answer people's comments on a pull request: fix each in rounds, validate, push, reply, hand back",
      ...workflowConventions(settings),
    },
    async (given) => {
      const run = builderRun(given, settings);
      const { number, url, baseSha: base, headSha: since, ticketKey } = run.input;
      const pullRequest = { number, url };
      const handOff = async (reason: string) => {
        await run.stage(handOver, { pr: pullRequest, label: LABEL, reason });
        return run.fail(reason);
      };

      const asked = await run.stage(asks, { pr: pullRequest, people: [...(args.people ?? [])] });
      if (asked.outcome === 'failed') {
        await run.stage(reply, {
          pr: pullRequest,
          label: LABEL,
          reviewed: REVIEWED,
          headSha: since,
          through: asked.output.after,
          answers: [],
          open: [],
        });
        return { asks: 0, open: [] };
      }
      const findings: z.infer<typeof NumberedFinding>[] = [...asked.output.findings];
      const req = await run.stage(requirements, { ticketKey: ticketKey ?? '' });

      let targets = findings;
      let open: { finding: string; detail: string }[] = [];
      const notes = new Map<string, { commit: string | null; note: string }>();
      const checked = new Map<string, { resolved: boolean; detail: string }>();
      let before: { ids: Set<string>; failed: string | null } = { ids: new Set(), failed: null };
      let round = 0;
      for (const iteration of run.loop('fix', { max: FIX_PASSES, feedback: FixFeedback, resume: true })) {
        round++;
        const fixed = await run.stage(fix, {
          requirements: req.files['requirements.md'],
          findings: { findings: targets },
          feedback: iteration.previous,
          ticketKey,
          base,
          description: run.input.body,
        });
        if (fixed.outcome === 'blocked') return handOff(`fix blocked: ${fixed.reason}`);
        for (const each of fixed.output.fixes) {
          const earlier = notes.get(each.finding);
          notes.set(each.finding, { commit: each.commit ?? earlier?.commit ?? null, note: each.note });
        }
        const hinted = await run.stage(jevFix, {
          findings: { findings: targets },
          fixed: fixed.output,
          since,
          thresholds: { clearYes: run.settings.clearYes },
        });
        const [agent, again] = await run.all([
          [checkFix, { findings: { findings: targets }, fixed: fixed.output, since, jev: hinted.output }],
          [validate],
        ] as const);
        if (agent.outcome === 'blocked') return handOff(`check-fix blocked: ${agent.reason}`);
        if (again.outcome === 'failed' && again.output.baseRed) {
          return run.fail(`the base is red: ${redTests(again.output)}`);
        }
        for (const item of agent.output.items) checked.set(item.finding, item);
        const unresolved = targets
          .filter((target) => checked.get(target.id)?.resolved !== true)
          .map((target) => ({
            finding: target.id,
            detail: checked.get(target.id)?.detail ?? 'check-fix did not report it',
          }));
        const fresh = agent.output.findings
          .filter((finding) => finding.severity !== 'low')
          .map((finding, index) => ({ ...finding, id: `F${round}-${index + 1}`, source: 'check-fix' as const }));
        const failed =
          again.outcome === 'failed'
            ? JSON.stringify([again.output.uncommitted, again.output.verify.failures ?? again.output.verify.tail])
            : null;
        open = [
          ...unresolved,
          ...fresh.map((finding) => ({ finding: finding.id, detail: finding.title })),
          ...(failed === null
            ? []
            : [{ finding: 'validate', detail: again.output.verify.tail.split('\n')[0] ?? 'validation failed' }]),
        ];
        findings.push(...fresh);
        if (open.length === 0) break;
        const changed = fixed.output.fixes.some((each) => each.commit !== null);
        const same =
          fresh.length === 0 &&
          failed === before.failed &&
          unresolved.length === before.ids.size &&
          unresolved.every((each) => before.ids.has(each.finding));
        // Another pass would meet the same findings with nothing changed, and a last pass that failed would fail the
        // run with the loop exceeded: either way, push and reply with what is open.
        if ((!changed && same) || round === FIX_PASSES) break;
        before = { ids: new Set([...unresolved.map((each) => each.finding), ...fresh.map((each) => each.id)]), failed };
        targets = [...targets, ...fresh];
        iteration.fail({ open: unresolved, fresh, validation: again.outcome === 'failed' ? again.output : null });
      }

      const pushed = await run.stage(push, { since });
      const left = new Set(open.map((each) => each.finding));
      const answers = asked.output.findings.map((ask) => ({
        id: ask.id,
        file: ask.file,
        title: ask.title,
        resolved: !left.has(ask.id),
        commit: notes.get(ask.id)?.commit ?? null,
        note: left.has(ask.id)
          ? (checked.get(ask.id)?.detail ?? 'check-fix did not report it')
          : (notes.get(ask.id)?.note ?? ''),
      }));
      const others = open
        .filter((each) => !each.finding.startsWith('P'))
        .map((each) => `${each.finding}: ${each.detail}`);
      await run.stage(reply, {
        pr: pullRequest,
        label: LABEL,
        reviewed: REVIEWED,
        headSha: pushed.output.headSha,
        through: asked.output.through ?? asked.output.after,
        answers,
        open: others,
      });
      return { asks: answers.length, open: open.map((each) => each.finding) };
    },
  );
}
