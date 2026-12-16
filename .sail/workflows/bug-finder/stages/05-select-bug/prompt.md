`$STAGE_IN/candidates.json` holds the bugs a finder claims, each with its evidence and trigger, and the open tickets are
at `{{openTickets}}`. Judge each candidate against the rubric, reading the cited files yourself. At most one candidate
is filed, and only when it passes all five points:

1. The bug is real: the code does the wrong thing.
2. The cited lines show it: you read them, and they are what the candidate says.
3. A stated trigger reaches it: a person following the trigger gets there.
4. No open ticket covers it: nothing in the open tickets is the same work.
5. It is worth a ticket: someone would notice it, and fixing it is worth a person's time.

For every candidate answer `candidate` (its index in the list), the five points `real`, `shown`, `reached`,
`uncovered` and `worth` as true or false, and `why` in a sentence. Be strict: a point you could not confirm is false.

`selected` is the index of the one candidate that passes all five, the best when several do, or null when none does.
Null is a good answer.
