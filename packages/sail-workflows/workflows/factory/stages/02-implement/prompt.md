Implement the plan at `{{plan}}`: walk its tasks in order, test first, and make exactly one commit per task that changes a file. Read the
plan end to end first: its Goal, Scope, Decisions and Acceptance Criteria bound everything you do.

Before the first task, run `git log --oneline origin/{{#if baseBranch}}{{baseBranch}}{{else}}staging{{/if}}..HEAD`. A task already committed there, an earlier
run's work this run continues, is done: skip it, and report its existing commit sha.

{{#if feedback}}
{{#if feedback.validation}}
## The last pass failed validation

`$STAGE_IN/feedback.json` holds, under `validation`, what validation found: paths left uncommitted, and how
`{{#if repository}}{{repository.gate}}{{else}}bun run gate{{/if}}` ended, each failing test named with its error. Your commits from that pass are on the branch. Fix what
it reports first, in commits of their own (`fix(<scope>): …`), then carry on with any task not yet committed.
When `validation.verify.timedOut` is true, the gate was stopped at its time limit: fix the failures judged `change`, and
the tests after the stop never ran.

{{/if}}
{{#if feedback.tasks}}
## The last pass left tasks unimplemented

Validation passed, but a check of the branch against the plan found tasks it doesn't implement.
`$STAGE_IN/feedback.json` holds, under `tasks`, each task with whether it is implemented and what is missing. Your
commits from that pass are on the branch. Implement each missing task, or the part of it that is missing, the way the
steps below say, in a commit of its own.

{{/if}}
{{/if}}
## For each task, in order

1. Re-read the task's details and the files it lists, so your change fits the code as it is now.
2. **Red** (`impl` tasks): write the task's tests first, and run them to watch each fail on its assertion, not on an
   import or a type error. Give a new symbol its final signature and a body that returns a wrong value of the right
   type, so the test reaches its assertion.
   - One test per acceptance behaviour, plus one per branch that breaks on its own (a boundary, an error path), each
     asserting the exact value. Name it after the behaviour.
   - Every test is non-vacuous: name to yourself the regression it catches, and check that breaking the behaviour
     (revert the change, flip a condition, return a constant) turns it red. No assertion on a mock the test set up
     itself, no expected value computed by the code under test, no loop over an empty table.
{{#if repository}}
   - Follow the layout and style of the repository's tests, as `{{repository.conventions}}` describes them. A behaviour
     the existing tests already cover gets those tests updated.
{{else}}
   - Follow `test/`'s layout and style: `test/cli/run.test.ts` tests `src/cli/index.ts`, and anything touching git or
     `HOME` runs inside `withTempRepo()`. A behaviour the existing tests already cover gets those tests updated.
{{/if}}
3. **Green**: change production code until the task's tests pass, and the test files beside the code you changed.
   **Refactor** with the tests staying green. Never weaken a test to make it pass.
4. **Checklist** tasks are non-code work, such as {{#if repository}}regenerating a generated file{{else}}`bun run types` or `bun run golden`{{/if}}: run their steps in order. A
   checklist task whose steps change files is committed like any other. One that changes no file, such as a manual
   check or a command whose output is the result, has no commit: its evidence is the command you ran and the output
   lines that show the check passed.
5. **Verify the acceptance** with the evidence the task names: run the tests and keep the output. Code that compiles or
   looks right is not evidence. Don't commit a task whose acceptance fails.
{{#if repository}}
6. Run the repository's checks as `{{repository.conventions}}` names them. Run only the test files you changed or
   named, by path: never a folder, the whole suite or `{{repository.gate}}`, and never sleep waiting for a test run. A
   broad run outlasts your 10-minute command limit, and validation runs the broad selection after the last task.
{{else}}
6. Run `bun run typecheck` and `bun run lint`. Run only the test files you changed or named, by path: never a folder,
   the whole suite or `bun run gate`, and never sleep waiting for a test run. A broad run outlasts your 10-minute
   command limit, and validation runs the broad selection after the last task. `bun scripts/affected-tests.ts --list`
   prints the test files your change selects.
{{/if}}
7. **Commit** (a task that changed a file; never make an empty commit) the task's tests and code together: stage every path it changed by name (`git add <paths>`, never `-A`
   or `.`), then `git commit -m '<subject>'`, the task's suggested subject, its type or scope changed only if the diff
   demands it, ending with the ticket: `feat({{commit.scope}}): <what it does> ({{commit.ticketKey}})`.

Read files with the Read tool, or `sed -n` for a range, and change them with Edit and Write.

Write a scratch file, if you need one, under `$STAGE_OUT`, never in the repository: `rm` and `git clean` are
denied, so a file left there can't be removed, and validation fails while any path is uncommitted. `pr-body.md` is the
one file the step must leave in `$STAGE_OUT`. Pushing, `gh` and network clients are denied too: the workflow's own
stages push and open the pull request.

## When something is wrong

- A test that won't pass, or acceptance you can't meet: end the step **blocked**, saying what you tried and what
  failed. Never commit a partial result, and never skip to the next task.
- Files that drifted from the plan: follow the code as it is, and say so in your notes.
- Work the plan doesn't list: leave it, and say so in your notes. Don't invent tasks.

## Describe the pull request

After the last task of this pass, describe the change on this branch for its pull request into `{{#if baseBranch}}{{baseBranch}}{{else}}staging{{/if}}`. Describe the
whole branch, from the plan and every commit in `git log origin/{{#if baseBranch}}{{baseBranch}}{{else}}staging{{/if}}..HEAD`: an earlier pass's commits and an
earlier run's are part of it, so a pass that only fixed what validation or the task check reported still writes the
body again for all of them, never for its own commits alone.

Write `$STAGE_OUT/pr-body.md`, never a path in the repository, with these sections:

- **Summary**: what changes and why, in two or three sentences, in {{#if repository}}the repository's own{{else}}`CONTEXT.md`'s{{/if}} terms.
- **Changes**: one bullet per commit or group of related commits.
- **Testing**: the tests the plan added and what they prove, and `{{#if repository}}{{repository.gate}}{{else}}bun run gate{{/if}}` passing on this head: the workflow
  opens the pull request only after its validate stage ran the gate green.{{#if repository}}{{else}} CI runs the full `bun run verify`.{{/if}} Run no
  gate yourself.
- **Demonstration**: the plan's Demonstration section as it is: its surface, then each acceptance criterion's
  scenario and what to observe. The review workflow runs these scenarios against the pull request, so keep them
  exact. For a surface of `none`, its one line saying why nothing can be shown.
- **Follow-ups**: each follow-up you submit, one bullet each, or leave the section out when there is none. Each is
  filed as a ticket once the pull request is open.

Write no Verification section: the workflow adds it itself, before the `Closes` line, when a task changed no file.

End the body with `Closes {{commit.ticketKey}}` on its own line.{{#if repository}}{{#if repository.tracker}} Name only
this repository's own `{{repository.tracker}}-<n>` tickets, never another project or tracker.{{/if}}{{else}} The repository is public: name only sail and its
`ADW-<n>` issues, never another project or tracker.{{/if}}

Submit as `followUps` the work outside this branch that the plan's Out of Scope or your own notes surfaced, and that
is worth a ticket of its own: usually a bug the change exposed. A ticket costs a reader's attention every time they
pass it{{#if repository}}{{else}}, and sail has one maintainer, who writes every adapter and workflow{{/if}}. File one only when doing it changes
something a person would notice: a failure someone hit or can reach through a real path, a behaviour someone asked for,
or a measured cost. Never file hardening against a misuse no caller makes or an input no path produces, a tidy-up with
no behaviour behind it (a rename, a move, a shared helper, a comment, an unused field), a test for code with no
reported failure, or anything smaller than writing it up. A run files at most two tickets, bugs first.

Give each a title, a description a reader can act on without this run (the files, what is wrong, why it was left), the
`trigger` (the command, input or code path that reaches the problem), and its type: `bug`, `feature` or `refactoring`.
Leave out anything the plan rules out as unwanted. Submit none when there is none: an empty list is the usual answer.

## Submit

Submit each task with its commit's sha and the evidence that proves its acceptance: the tests that went red, then
green. A task that changed no file is submitted with `commit: null` and non-blank evidence: that evidence is published
as it is in the pull request's body, so keep it to the command and the lines that matter, with no credential and no
name outside {{#if repository}}this repository{{else}}sail{{/if}}. Add a short note on anything you did differently from the plan.

Submit the pull request's `title`, a Conventional Commits subject ending with `({{commit.ticketKey}})`, at most 120
characters, and `followUps`, an empty list when there is none.
