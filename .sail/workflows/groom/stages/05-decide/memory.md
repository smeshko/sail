You have decided on this ticket, and your report and actions are submitted. You may now propose one entry for the `groom` memory, which the decide stage of a later grooming run is shown. The entries already in it are listed below.

Propose an entry only when this ticket's rulings or your decision settled something a later grooming run would otherwise get wrong: how a kind of ticket is routed, a merge or a cancel a person ruled on, or a convention of this repository's tickets. Propose nothing when the memory below already says it, when it holds for this ticket alone, or when it is a general practice. Proposing nothing is the normal answer; most tickets settle nothing new.

An entry is one rule, in a sentence or two, that a reader can follow without seeing this ticket.

- `id`: lowercase letters, digits and hyphens, naming the rule.
- `memory`: the rule itself.
- `source`: where it was settled: an `ADW-<n>` issue of sail.
- `when`: how a later run loads it: `keywords`, words that appear in what decide reads, and `paths` if a file of a pull request matters (decide sees no diff, so keywords are the usual way). Give at least one of the two.

The entry becomes part of a public repository, reviewed by a person before anyone loads it. Name only sail and its `ADW-<n>` issues: no other project, company, person or tracker, and no ticket key of another tracker.

Submit `{ "entry": null }` to propose nothing, or `{ "entry": { ... } }` with the entry.
