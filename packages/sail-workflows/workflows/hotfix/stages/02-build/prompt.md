Fix the bug the ticket at `{{brief}}` reports. There is no plan: the ticket and the scout's causes are the whole ask.
`$STAGE_IN/causes.json` holds the likely causes the scout named, most likely first. Work from the **first**.

{{#if feedback}}
## The last pass failed validation

`$STAGE_IN/feedback.json` holds what validation found: paths left uncommitted, and how `{{#if repository}}{{repository.gate}}{{else}}bun run gate{{/if}}` ended. Your
commit from that pass is on the branch. Fix what it reports first, in a commit of its own, then check the change still
fixes the bug.

{{/if}}
## The ship criteria

The fix ships as a pull request for the light review only while it stays small. Stay inside these limits:

- at most 3 files and 100 changed lines outside `test/` (a test under `test/` does not count);
- no change to `schemas/`, the modules that define what a run or a watcher writes, `src/sdk/`, `types/`,
  `package.json`, `bun.lock`, permissions and guardrails, or a gate file (`.github/`, the toolchain configs, the review
  workflow's files);
- a test under `test/` that fails without the fix and passes with it.

If the fix cannot stay inside them, make the smallest one you can anyway: a person picks up what misses them.

## Steps

1. Run `git log --oneline origin/{{#if baseBranch}}{{baseBranch}}{{else}}staging{{/if}}..HEAD`: a commit there is an earlier pass's work this run continues.
2. Read the first cause's `where`, then the code around it.
3. Write the failing test first under `test/`, and run it to watch it fail on the bug.
4. Make the smallest fix, and watch the test pass.
5. Run {{#if repository}}the repository's checks as `{{repository.conventions}}` names them{{else}}`bun run typecheck` and `bun run lint`{{/if}}.
6. Stage the files by name (`git add <paths>`, never `-A` or `.`) and make one commit:
   `fix(<scope>): <what it fixes> ({{ticketKey}})`.
7. Write `$STAGE_OUT/pr-body.md`, never a path in the repository, with these sections:
   - **Summary**: what was wrong and what changes, in two or three sentences.
   - **Changes**: one bullet per file or group of related edits.
   - **Demonstration**: a `## Demonstration` section with its surface, then one bullet per behaviour fixed: the
     command to run and what to observe. The review runs these.
   - A last line `Closes {{ticketKey}}`.

{{#if repository}}{{#if repository.tracker}}
   Name only this repository's own `{{repository.tracker}}-<n>` tickets.
{{/if}}{{else}}
   The repository is public: name only sail and its `ADW-<n>` issues.
{{/if}}

Write a scratch file, if you need one, under `$STAGE_OUT`, never in the repository: validation fails while any path
is uncommitted. Pushing, `gh` and network clients are denied: the workflow's own stages push and open the pull request.

If the bug cannot be fixed from the first cause, end **blocked**, saying what you found, and commit nothing.

## Submit

Submit the pull request's `title`, a Conventional Commits subject ending with `({{ticketKey}})` and at most 120
characters, and `notes` on anything you did differently from what the ticket asks.
