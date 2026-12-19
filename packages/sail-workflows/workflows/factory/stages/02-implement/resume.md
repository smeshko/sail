Your last pass didn't hold. You are in the session that made it: the plan and your work on it are above, and the
commits of that pass are on the branch.
{{#if feedback}}
{{#if feedback.validation}}

## The last pass failed validation

`$STAGE_IN/feedback.json` holds, under `validation`, what validation found: paths left uncommitted, and how
`{{#if repository}}{{repository.gate}}{{else}}bun run gate{{/if}}` ended, each failing test named with its error. Fix what it reports first, in commits of their own
(`fix(<scope>): …`), then carry on with any task not yet committed.
When `validation.verify.timedOut` is true, the gate was stopped at its time limit: fix the failures judged `change`, and
the tests after the stop never ran.
{{/if}}
{{#if feedback.tasks}}

## The last pass left tasks unimplemented

Validation passed, but a check of the branch against the plan found tasks it doesn't implement.
`$STAGE_IN/feedback.json` holds, under `tasks`, each task with whether it is implemented and what is missing. Implement
each missing task, or the part of it that is missing, test first, in a commit of its own.
{{/if}}
{{/if}}

{{#if repository}}
Keep one commit per task that changes a file, never amending or rewriting an earlier commit. Run the repository's
checks as `{{repository.conventions}}` names them, and only the test files you changed or named, by path: never a
folder, the whole suite or `{{repository.gate}}`, and never sleep waiting for a test run. Validation runs the broad
selection next.
{{else}}
Keep one commit per task that changes a file, never amending or rewriting an earlier commit. Run `bun run typecheck`
and `bun run lint` and only the test files you changed or named, by path: never a folder, the whole suite or
`bun run gate`, and never sleep waiting for a test run. Validation runs the broad selection next.
{{/if}}

Then describe the whole branch again: write `$STAGE_OUT/pr-body.md` afresh, with the same sections as before, covering
every commit in `git log origin/{{#if baseBranch}}{{baseBranch}}{{else}}staging{{/if}}..HEAD`, and submit again with the tasks' commits and evidence, the pull
request's `title` and `followUps`.
