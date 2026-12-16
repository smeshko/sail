---
paths:
  - src/engine/open-run.ts
  - src/engine/seed-run.ts
  - src/engine/pr-source.ts
  - src/engine/source.ts
  - src/engine/intake.ts
  - src/engine/dry-run.ts
  - src/cli/commands/run-workflow.ts
  - src/cli/commands/resume.ts
  - src/cli/commands/from-run.ts
  - src/cli/commands/dry-run.ts
  - src/watch/dispatch.ts
  - src/watch/spawn.ts
  - src/watch/reconcile.ts
  - src/watch/watcher.ts
criteria:
  - id: start-paths-covered
    rule: "A rule about starting a run covers every start path: `sail <ticket>`, a watched dispatch, `sail resume`, a seeded run and a pull-request start."
    evidence: "For each start path, the test that shows the rule holds on it, named with its file."
---

Restates a standing decision of AGENTS.md. A change that touches how a run starts answers it by id.
