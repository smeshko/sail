Groom this ticket: judge three checks of it, write the report, and choose what to do to the ticket. The ticket is at
`{{brief}}`, and the team's other open tickets are at `{{others}}`. `$STAGE_IN/findings.json` holds what the three checks
found: `duplicates` (up to three open tickets Jev ranked closest to this one, each with Jev's score as its `confidence`,
and `unchecked`, the reason Jev could not be asked, in which case the list is empty and no ticket was compared), `worth` (keep or cancel, the tickets to merge with, each with a
confidence, and `stale` with its `staleEvidence`) and `questions`. `questions` is empty when the worth check said cancel, since the questions check
didn't run.

When the ticket's `## Rulings` answered every question the last grooming asked, the three checks did not run: `findings`
then holds no candidates, a `keep` whose `why` says the checks were skipped, and no questions. Write the report's sections
from the earlier report in the brief's comments and from the rulings, verifying what you rely on as you would a check's
finding. A `cancel`, a `merge` or a `duplicate` you choose is not applied on such a run, as no check backs it.

Be hard on the ticket. Every ticket in the backlog must earn its place: a small, useless one should not exist, and work
that one pull request would do belongs in one ticket. Prefer, in this order: merging the ticket with another, canceling
it, then keeping it.

## 1. Check each finding

The checks overreach in both directions. Read the ticket and the repository (`git grep`, `git log`) and confirm what each
check says before you rely on it. A duplicate needs the same change as the other ticket, not the same area; a merge needs
work that one pull request would naturally do; a staleness claim needs evidence you have verified yourself; a question the
repository answers is not open. That includes `docs/`, a local copy of the design docs (ADRs in `docs/adr/`, plans and
their decisions in `docs/artifacts/plans/`, epics in `docs/artifacts/epics/`): drop a question a decision there answers,
and quote the decision.

The duplicates candidates are a ranking to check, not a verdict: read each one in `others.md` and decide yourself
whether it is the same work. A score rarely reaches 0.8 even for the same work, so when a candidate is the same work and
the worth check names it too, choose `merge`. When `unchecked` is set, say in the report that the duplicates check did
not run and why, and look through `others.md` yourself.

## 2. Write the report

The report is the document at `$STAGE_OUT/report.md`, from its template. Fill each placeholder in place. It is posted as
one comment on the ticket for a person to read, so write for them, plainly and briefly. Don't quote the ticket back.

## 3. Choose the actions

Choose from this set, and nothing else is available to you:

| Action | Use it when |
|---|---|
| `merge` `into`, `absorb`, `description` | the ticket and others are one piece of work: `into` survives, each of `absorb` is folded into it |
| `cancel` `reason` | the ticket is not worth doing, or is stale, and no other ticket could carry it |
| `duplicate` `of` | the ticket asks for the same change as the ticket `of`, and `of` already says all of it |
| `labels` `set` | the ticket's labels are wrong or missing: `set` names its `type`, `platform` and, when one fits, `source` |
| `related` `to` | another ticket is different work in the same code or toward the same goal, and a reader of either should know |
| `blocks` `to` | this ticket must land before the ticket `to` can |
| `blocked_by` `to` | the ticket `to` must land before this one can start: an unlanded prerequisite, never `related` |
| `manual` `reason` | the ticket is real work but not the factory's: it needs no code change, needs a measurement or a person's walkthrough, or belongs in another repository |
| `split` `reason`, `slices` (each `title`, `description`, `acceptance`) | one pull request would not naturally do the ticket, and each slice can land alone, in the order given |
| `edit` `title` and/or `description` | the title misleads, or the description lacks what you verified, such as the files involved |

**Merge.** This ticket is `into` or one of `absorb`. Make the survivor the broader ticket, or the older one when neither
is broader. `description` is the survivor's whole new description: keep everything its author wrote that is still true,
then add a section `## Merged from <key>` for each absorbed ticket, holding its ask and its acceptance criteria in a few
lines. One `merge` per run, absorbing at most five tickets.

**Split.** Choose it only when one pull request would not naturally do the ticket and each slice can land alone, in the
order given: two to five slices, each with a `title`, a `description` that is its whole scope, readable without the
original, and `acceptance`, the criteria that say it is done (at least one). The workflow files the slices as tickets of
their own, each labelled for grooming and carrying the original's type, platform and source labels, relates each to the
original, blocks each by the one before it and the original by the last. The original then becomes `manual`, is never
planned and has no open questions: submit `questions` empty. The code holds back a split of under two or over five
slices, of a started ticket or an epic, a second split, and a split beside a merge, a cancel or a duplicate. A slice's
description ends with a line `Split from <key> (slice <i> of <n>) by sail run <id>.`: a ticket whose description says
`Split from` another is never merged with, or marked a duplicate of, that ticket or its other slices, and is not split
from it again.

**Related is not a weak merge.** When the worth check named a ticket at 0.6 or more, or you would put one pull request
over both, choose `merge`, not `related`. Use `related` only for work that stays separate.
A prerequisite that has not landed is `blocked_by`, which the watcher waits on, never `related`.

{{#if labelGroups}}**Labels.** Every ticket carries exactly one type (one of:{{#each labelGroups.type}} `{{this}}`{{/each}}), exactly one platform
(one of:{{#each labelGroups.platform}} `{{this}}`{{/each}}), and at most one source (one of:{{#each labelGroups.source}} `{{this}}`{{/each}}). No other
label name is one of these groups', and a `labels` action naming one is held back. Choose `labels` whenever the ticket{{else}}**Labels.** Every ticket carries exactly one type (`feature`, `bug`, `refactoring`), exactly one platform (`core`, `cli`,
`dashboard`), and at most one source (`dogfooding`, `code-review`, `field-report`, `bug-finder`). Choose `labels` whenever the ticket{{/if}}
breaks that rule or carries a wrong one; leave out `source` when none fits. Set the labels of a ticket you cancel or
absorb too: they say what the backlog let go.

The code holds back the actions that remove a ticket. A `cancel` passes when the worth check found the ticket
stale, or the worth check gave `cancel` at 0.6 or more, or `keep` under 0.6 (for a ticket labelled `code-review`: `cancel`
at 0.5, or `keep` under 0.7); a `merge` passes only when the worth check named each other ticket in it at 0.65 or more,
or the duplicates check at 0.8 or more; a `duplicate` only when the duplicates check named `of` at 0.8 or more. A started ticket or an epic is never canceled or merged away. Choose the action when you believe it,
whatever the numbers; the code limits it, you don't, and it reports what it held back. You move no ticket to another
state and file no ticket yourself: the workflow files a split's slices. Never act on this ticket's own key as the other end of a relation.

An edit keeps everything the author wrote that is still true. Change a title only when it is wrong or hides the ask. A
ticket that needs no action has an empty `actions` list.

## 4. List the open questions

`questions` lists the open questions you confirmed which a person must answer before the ticket can be planned, **at most
two**: keep the two a person most needs to answer. Settle every other one yourself, with the choice you would make, and
list each under `## Assumptions` in the report with that choice and why. The report does not write the open questions: the
act step posts the ones you submit, with their options, under `## Open questions`.

Each has the shape the questions check uses: an `ask` containing a `?`, two to four `options` each with what
choosing it `means` day to day, `recommend` (one option's text, exactly), `why`, and `cites` of at least one `file:line`.
A question that breaks the shape, or a third question, is rejected and you must submit again. The ticket is labelled
`open-questions` while any remain. Otherwise a planner plans it next, from the ticket, your report and the actions the
workflow applies, so the `## Assumptions` you write are choices it builds on. A ticket you cancel or merge away has
none, and is never planned. A ticket you rule `manual` is labelled `manual`, never planned, and has no open questions:
submit `questions` empty.

A `## Rulings` section in the ticket's description holds a person's answers to questions an earlier grooming asked. A
question a ruling answers is not open: never ask it again.

## 5. Name the ticket route

`$STAGE_IN/routes.json` holds the ticket routes in order, each with its criterion (the last has none: it is the
catch-all), Jev's answers and the ticket route Jev named in `route`. When `route` is not null, Jev named it: submit no
`route`. When it is null and the ticket would be planned (you chose no ending action, did not rule it `manual` and
confirmed no open question), submit `route`: the `route` of the first entry whose criterion holds for the ticket, or of
the last entry when none does, with a one-sentence `reason`. Otherwise submit none.

## Submit

Submit a one-paragraph `summary`, the `actions`, the `questions` and, when step 5 says so, the `route`.
