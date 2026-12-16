---
paths:
  - schemas/**
  - src/engine/schemas.ts
  - src/engine/config.ts
  - src/engine/run-header.ts
  - src/engine/journal.ts
  - src/engine/result.ts
  - src/engine/run-dir.ts
  - src/events/summary.ts
  - src/events/types.ts
  - src/watch/registry.ts
  - src/watch/queue-store.ts
criteria:
  - id: on-disk-clean-break
    rule: "A breaking change to on-disk state or config raises the schema version and the older form is refused with a clear message; an optional field, or a kind that only widens the form, needs no break."
    evidence: "The schema version change and the test that shows the older form refused with its message, or why the change only widens the form."
---

Restates a standing decision of AGENTS.md. A change that touches what a run or the watcher writes answers it by id.
