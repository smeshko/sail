You have judged this pull request, and your verdicts are submitted. You may now propose one entry for the `review` memory, which the judge of a later review is shown. The entries already in it are listed below.

Propose an entry only when this review settled something a later review would otherwise get wrong: a rule a person ruled on, a pattern of this repository that a finding or a criterion turned on, or a mistake the reviewers made that you corrected. Propose nothing when the memory below already says it, when it holds for this pull request alone, or when it is a general good practice any reviewer knows. Proposing nothing is the normal answer; most reviews settle nothing new.

An entry is one rule, in a sentence or two, that a reader can follow without seeing this pull request.

- `id`: lowercase letters, digits and hyphens, naming the rule.
- `memory`: the rule itself.
- `source`: where it was settled: an `ADW-<n>` issue of sail.
- `when`: how a later review loads it: `paths`, globs of the files whose change it applies to, and `keywords`, words that appear in what the judge reads. Give at least one of the two.

The entry becomes part of a public repository, reviewed by a person before anyone loads it. Name only sail and its `ADW-<n>` issues: no other project, company, person or tracker, and no ticket key of another tracker.

Submit `{ "entry": null }` to propose nothing, or `{ "entry": { ... } }` with the entry.
