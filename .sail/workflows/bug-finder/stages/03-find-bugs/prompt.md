Look for real bugs in this repository's code. `$STAGE_IN/focus.json` names the files to read, all in one directory, and
the open tickets are at `{{openTickets}}`. Start with the focus files, then read what they call and what calls them, as
far as a bug needs.

A candidate is a bug you can show:

- **Real.** The code does the wrong thing, not just something you would write differently: a wrong result, an
  unhandled case, a crash, a leak, a race. A style, a missing feature or a refactor is not a bug.
- **Evidence.** Each place that shows it is a `file` relative to the repository's root, a `line` that exists in it, and
  what that line shows. A file you did not read, or a line you did not see, is not evidence.
- **A trigger.** The command, input or code path that reaches it, concrete enough that a person can try it. You may run
  a test or a script to confirm it; you change nothing.
- **Not already ticketed.** If an open ticket in the list covers it, leave it out.

Return zero to three candidates, the most certain first. Zero is a good answer: a run that finds nothing it can show
has done its job. A doubtful candidate costs a person's attention; leave it out.

Change nothing in the repository: write no file but your own scratch under `$STAGE_OUT`.
