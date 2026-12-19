// factory: a planned ticket in, a pull request out, along the plan lifecycle: load the plan groom attached to the ticket,
// implement it task by task, test first, validate it, check every task is implemented, then open the pull request
// with the title and the body implement's last pass wrote, the body carrying the evidence of any task that changed no
// file (the verification stage). A run that continues a kept branch merges the base branch in before implement, and a conflict
// hands the ticket over with nothing pushed (sync-staging). A ticket with no plan attached
// fails the run before any work: groom plans it. An implement that ends in error pushes the branch as any failed run
// that committed does. A run that ends because an agent
// blocked, or because no plan is attached, hands its ticket to a person (the hand-over-ticket stage): another run
// would end the same way, so the watcher must not retry it. The follow-ups the run found are
// filed as tickets of their own once the pull request is open. The pull request carries the `factory` label, so the
// review workflow picks it up: the deep review, the demonstration and the merge are its.
// Composition only: every contract lives on its stage, and every check that needs no judgment is a script.
// factory() builds it from a repository's arguments (lib/builder.ts); with none it is sail's own.
import { type ProducedFile, workflow, type z } from 'sail';
import { ticket } from 'sail/intakes';
import { type BuilderArguments, builderRun, builderSettings, workflowConventions } from '../../lib/builder';
import { fileFollowUps } from '../../stages/file-follow-ups/stage';
import { handOverTicket } from '../../stages/hand-over-ticket/stage';
import { open } from '../../stages/open/stage';
import { redTests, timedOutAlone, validate } from '../../stages/validate/stage';
import { PassFeedback, Settings } from './schemas';
import { loadPlan } from './stages/01-load-plan/stage';
import { type Implemented, implement } from './stages/02-implement/stage';
import { jevTasks } from './stages/03-jev-tasks/stage';
import { checkTasks } from './stages/04-check-tasks/stage';
import { syncStaging } from './stages/05-sync-staging/stage';
import { verification } from './stages/06-verification/stage';
import { keepWork } from './stages/07-keep-work/stage';

const IMPLEMENT_PASSES = 3;

/** factory's arguments: the base every builder takes. */
export type FactoryArguments = BuilderArguments;

/**
 * The factory workflow for a repository's arguments: its designation label is the `factory` label, which its pull
 * request carries too; the gate, the conventions file and the extra stages are the base's.
 */
export function factory(args: FactoryArguments = {}) {
  const settings = builderSettings(args);
  const LABEL = settings.labels.factory;
  return workflow(
    'factory',
    {
      intake: ticket,
      version: 22,
      settings: Settings,
      // The watch polls project.yaml's `label` unless the factory's own label is another.
      watch: { every: '5m', ...(LABEL === 'factory' ? {} : { label: LABEL }) },
      // Two at a time: their broad test runs take turns on the machine's gate lock (ADW-443). Without it, two factory runs
      // beside the reviews loaded the machine until every gate turned flaky (ADW-444).
      maxConcurrentRuns: 2,
      description: "load groom's plan, implement test first, validate, check the tasks, pull request, follow-ups",
      ...workflowConventions(settings),
    },
    async (given) => {
      const run = builderRun(given, settings);
      // A run that ends after implement committed pushes its branch, with no pull request, and its reason names it.
      const failKeeping = async (reason: string) => {
        const kept = await run.stage(keepWork, {}, { onError: 'return' });
        if (kept.outcome === 'error')
          return `${reason} (its commits could not be pushed: they are only in the local worktree)`;
        return kept.output.pushed ? `${reason} (its commits are pushed as ${kept.output.branch})` : reason;
      };
      const handOff = async (reason: string, keep = true) => {
        const full = keep ? await failKeeping(reason) : reason;
        await run.stage(handOverTicket, {
          ticketKey: run.input.ticketKey,
          label: LABEL,
          reason: full,
          workflow: 'factory',
          unstart: true,
        });
        return run.handOver(full, { nextStep: `clear the cause and put \`${LABEL}\` back to run it again` });
      };
      // The plan groom wrote and attached to the ticket: the factory plans nothing itself.
      const p = await run.stage(loadPlan, { ticketKey: run.input.ticketKey });
      if (p.outcome === 'failed' || p.output.plan === null) return handOff(`no plan: ${p.output.note}`, false);
      const synced = await run.stage(syncStaging, { ticketKey: run.input.ticketKey });
      if (synced.output.conflicts.length > 0)
        return handOff(`${settings.base} conflicts with the kept branch: ${synced.output.conflicts.join(', ')}`, false);
      const planFile = p.files['plan.md'];
      const commit = { ticketKey: run.input.ticketKey, slug: p.output.plan.slug, scope: p.output.plan.scope };

      // implement-plan, its final validation, then a surface check that every task is implemented: a failed validation,
      // or a task left out, goes back to implement. Tests failing on the base too end the run: no pass would fix them.
      // A failed last pass would fail the run with the loop exceeded: break instead, so the run fails below, saying why.
      // A task implement reported with no commit changed no file: it counts as implemented on its evidence, decided here
      // in code, whatever the task check answered for it.
      let implemented = false;
      let verified: { id: string; evidence: string }[] = [];
      // The pull request's title, body and follow-ups, as the last pass wrote them for the whole branch.
      let described: {
        title: string;
        body: ProducedFile;
        followUps: z.infer<typeof Implemented>['followUps'];
      } | null = null;
      let passes = 0;
      for (const iteration of run.loop('implement', { max: IMPLEMENT_PASSES, feedback: PassFeedback, resume: true })) {
        passes++;
        // An implement that ends in error, over its budget say, may have committed: its branch is pushed, so the next
        // attempt continues from it, rather than lost with the worktree as a stage error would leave it.
        const impl = await run.stage(
          implement,
          { plan: planFile, commit, feedback: iteration.previous },
          { onError: 'return' },
        );
        if (impl.outcome === 'error') return run.fail(await failKeeping(`implement ended in error: ${impl.reason}`));
        if (impl.outcome === 'blocked') return handOff(`implement blocked: ${impl.reason}`);
        described = { title: impl.output.title, body: impl.files['pr-body.md'], followUps: impl.output.followUps };
        // Kept across passes by id: a later pass that leaves such a task out keeps its earlier evidence, a later report of
        // it replaces that evidence, and a later commit for it takes it off the list.
        const reported = new Map(impl.output.tasks.map((task) => [task.id, task]));
        verified = [
          ...verified.filter((task) => !reported.has(task.id)),
          ...impl.output.tasks.filter((task) => task.commit === null).map(({ id, evidence }) => ({ id, evidence })),
        ];
        let v = await run.stage(validate);
        if (v.outcome === 'failed' && v.output.baseRed)
          return run.fail(await failKeeping(`${settings.base} is red: ${redTests(v.output)}`));
        // A gate stopped at its time limit with nothing that is the change's, no failure judged `change` and nothing
        // uncommitted, is validated once more in this pass: another implement pass would fix nothing. A second one fails.
        if (v.outcome === 'failed' && timedOutAlone(v.output)) {
          v = await run.stage(validate);
          if (v.outcome === 'failed' && timedOutAlone(v.output)) {
            return run.fail(await failKeeping(`validation timed out twice: ${v.output.verify.tail.split('\n')[0]}`));
          }
        }
        if (v.outcome === 'failed' && v.output.baseRed)
          return run.fail(await failKeeping(`${settings.base} is red: ${redTests(v.output)}`));
        if (v.outcome === 'failed') {
          if (passes === IMPLEMENT_PASSES) break;
          iteration.fail({ validation: v.output, tasks: null });
          continue;
        }
        // Jev first: when it answers every task with a clear yes the agent's session is not paid for. The tasks implement
        // reported with no commit are not asked about: Jev has no diff to judge them on.
        const asked = await run.stage(jevTasks, {
          plan: planFile,
          verified: verified.map((task) => task.id),
          thresholds: { clearYes: run.settings.clearYes },
        });
        let tasks = asked.output.checked;
        if (tasks === null) {
          const checked = await run.stage(checkTasks, {
            plan: planFile,
            jev: asked.output,
            verified: verified.map((task) => task.id),
          });
          if (checked.outcome === 'blocked') return handOff(`check-tasks blocked: ${checked.reason}`);
          tasks = checked.output;
        }
        const accepted = new Set(verified.map((task) => task.id));
        tasks = {
          ...tasks,
          tasks: tasks.tasks.map((task) =>
            !task.implemented && accepted.has(task.id)
              ? { ...task, implemented: true, evidence: "no commit: accepted on implement's evidence" }
              : task,
          ),
        };
        if (tasks.tasks.some((task) => !task.implemented)) {
          if (passes === IMPLEMENT_PASSES) break;
          iteration.fail({ validation: null, tasks });
          continue;
        }
        implemented = true;
        break;
      }
      if (!implemented || described === null) {
        return run.fail(
          await failKeeping(`implement: validation or a task still fails after ${IMPLEMENT_PASSES} passes`),
        );
      }

      // create-pr, from what the pass that ended the loop wrote.
      // A task implement reported with no commit has its evidence copied into the body, by a script, before it is sent.
      let body = described.body;
      if (verified.length > 0) body = (await run.stage(verification, { body, tasks: verified })).files['pr-body.md'];
      const pr = await run.stage(open, {
        title: described.title,
        body,
        ticketKey: run.input.ticketKey,
        labels: [LABEL],
      });

      // What implement's last pass found beside the change: each a ticket, listed on the pull request.
      const followUps = described.followUps.map((each) => ({ ...each, fromReview: false }));
      if (followUps.length > 0) {
        await run.stage(fileFollowUps, {
          followUps: { followUps },
          pr: pr.output,
          origin: `the factory run on ${run.input.ticketKey}`,
        });
      }
      return { pr: pr.output };
    },
  );
}
