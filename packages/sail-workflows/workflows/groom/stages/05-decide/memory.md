Your decision and report are your work, and they come first: this part changes nothing of them. Your output may also hold `memoryEntry`, one entry for the `groom` memory, which the decide stage of a later grooming run is shown. Leaving `memoryEntry` out is the normal answer; most tickets settle nothing new. The ids of the entries the memory already holds follow these rules.

Propose an entry only when this ticket's rulings or your decision settled something a later grooming run would otherwise get wrong: how a kind of ticket is routed, a merge or a cancel a person ruled on, or a convention of this repository's tickets. Propose nothing when the memory already says it (its ids are listed below), when it holds for this ticket alone, or when it is a general practice.

An entry is one rule, in a sentence or two, that a reader can follow without seeing this ticket.

- `id`: lowercase letters, digits and hyphens, naming the rule.
- `memory`: the rule itself.
{{#if repository}}
- `source`: where it was settled: a ticket or pull request of this repository.
{{else}}
- `source`: where it was settled: an `ADW-<n>` issue of sail.
{{/if}}
- `when`: how a later run loads it: `keywords`, words that appear in what decide reads, and `paths` if a file of a pull request matters (decide sees no diff, so keywords are the usual way). Give at least one of the two.

{{#if repository}}
The entry becomes part of this repository, reviewed by a person before anyone loads it.{{#if repository.tracker}} Name only this repository's own `{{repository.tracker}}-<n>` tickets: no other project or tracker.{{/if}}
{{else}}
The entry becomes part of a public repository, reviewed by a person before anyone loads it. Name only sail and its `ADW-<n>` issues: no other project, company, person or tracker, and no ticket key of another tracker.
{{/if}}
