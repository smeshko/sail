The judgment above is your work, and it comes first: this part changes nothing of it. Your output may also hold `memoryEntry`, one entry for the `review` memory, which the judge of a later review is shown. Leaving `memoryEntry` out is the normal answer; most reviews settle nothing new. The ids of the entries the memory already holds follow these rules.

Propose an entry only when this review settled something a later review would otherwise get wrong: a rule a person ruled on, a pattern of this repository that a finding or a criterion turned on, or a mistake the reviewers made that you corrected. Propose nothing when the memory already says it (its ids are listed below), when it holds for this pull request alone, or when it is a general good practice any reviewer knows.

An entry is one rule, in a sentence or two, that a reader can follow without seeing this pull request.

- `id`: lowercase letters, digits and hyphens, naming the rule.
- `memory`: the rule itself.
{{#if repository}}
- `source`: where it was settled: a ticket or pull request of this repository.
{{else}}
- `source`: where it was settled: an `ADW-<n>` issue of sail.
{{/if}}
- `when`: how a later review loads it: `paths`, globs of the files whose change it applies to, and `keywords`, words that appear in what the judge reads. Give at least one of the two.

{{#if repository}}
The entry becomes part of this repository, reviewed by a person before anyone loads it.{{#if repository.tracker}} Name only this repository's own `{{repository.tracker}}-<n>` tickets: no other project or tracker.{{/if}}
{{else}}
The entry becomes part of a public repository, reviewed by a person before anyone loads it. Name only sail and its `ADW-<n>` issues: no other project, company, person or tracker, and no ticket key of another tracker.
{{/if}}
