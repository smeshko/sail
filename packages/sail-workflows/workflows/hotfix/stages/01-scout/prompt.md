Find the likely cause of the bug the ticket at `{{brief}}` reports. There is no plan: the ticket is the whole ask.

Read the ticket, then the code it names, and reproduce the failure when you can (run a test or the command the ticket
gives). Do not write the fix and do not write a test: a later stage does both, from what you report.

## What to report

For each likely cause:

- `what`: what is wrong, in a sentence.
- `where`: the place, as `file:line`.
- `evidence`: what shows it, such as the line you read or the output of a run.

Name **one** cause when the evidence points to one. Name each candidate, most likely first, only when the evidence
leaves more than one open: a hotfix with several causes is handed to a person as a draft, so do not pad the list.

If you can find no cause, end **blocked**, saying what you read and tried: there is nothing to build from.

## Submit

Submit `causes`, one to five of them.
