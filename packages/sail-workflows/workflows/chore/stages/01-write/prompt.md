Make the prose change the ticket at `{{brief}}` asks for. There is no plan: the ticket is the whole ask. Change `.md`
files only, and never one under `.sail/`, `packages/sail-workflows/`, `src/`, `test/`, `types/`, `schemas/` or `.github/`:
those are not prose.
A ticket that needs any other file changed is not a chore: end **blocked**, saying what else must change, and commit
nothing.

{{#if feedback}}
## The last pass failed validation

`$STAGE_IN/feedback.json` holds what validation found: paths left uncommitted, and how `{{#if repository}}{{repository.gate}}{{else}}bun run gate{{/if}}` ended. Your
commit from that pass is on the branch. Fix what it reports first, in a commit of its own, then check the change still
does what the ticket asks.

{{/if}}
## Steps

1. Run `git log --oneline origin/{{#if baseBranch}}{{baseBranch}}{{else}}staging{{/if}}..HEAD`: a commit there is an earlier pass's work this run continues.
2. Read the ticket, then the files it names, so the wording you write fits the text around it and {{#if repository}}the terms `{{repository.conventions}}` uses{{else}}`CONTEXT.md`'s terms{{/if}}.
3. Make the change. Keep what the text already says correctly.
4. Run {{#if repository}}the repository's checks as `{{repository.conventions}}` names them{{else}}`bun run lint`{{/if}}.
5. Stage the files by name (`git add <paths>`, never `-A` or `.`) and make one commit:
   `docs(<scope>): <what it does> ({{ticketKey}})`.
6. Write `$STAGE_OUT/pr-body.md`, never a path in the repository, with these sections:
   - **Summary**: what changes and why, in two or three sentences.
   - **Changes**: one bullet per file or group of related edits.
   - **Demonstration**: its first line is `Surface: none. A prose-only change: nothing a user runs changes.`
   - A last line `Closes {{ticketKey}}`.

{{#if repository}}{{#if repository.tracker}}
   Name only this repository's own `{{repository.tracker}}-<n>` tickets.
{{/if}}{{else}}
   The repository is public: name only sail and its `ADW-<n>` issues.
{{/if}}

Write a scratch file, if you need one, under `$STAGE_OUT`, never in the repository: validation fails while any path
is uncommitted. Pushing, `gh` and network clients are denied: the workflow's own stages push and open the pull request.

## Submit

Submit the pull request's `title`, a Conventional Commits subject ending with `({{ticketKey}})` and at most 120
characters, and `notes` on anything you did differently from what the ticket asks.
