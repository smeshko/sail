# AGENTS.md

## What this is

sail is a software factory: a ticket goes in and a pull request comes out, along a workflow the repository defines.
[`CONTEXT.md`](CONTEXT.md) is its glossary.

## Commands

Bun `>=1.4.5` is the only runtime. No command needs Node.

- `bun install`: installs dependencies and points `core.hooksPath` at `.githooks`, so the pre-push hook runs `gate`.
- `bun run verify`: typecheck, lint, then every test with the coverage gate. A change is green when this passes. It is
  CI's check, and locally it stops before the tests: the whole suite runs only where `CI` is set, or with
  `SAIL_FULL_SUITE=1`. It first warns, without refusing, when the running Bun is not the one
  `.github/workflows/verify.yml` pins, printing the command that runs it on that Bun.
- `bun run test <path>`: tests without the coverage gate. A path filters the run; with none, or `./test`, it is the whole
  suite, refused locally as above. Each test gets 60 s unless you pass `--timeout`. The files run in parallel, a worker
  per core, slowest first by the timings the last runs recorded; `--parallel=1` runs them one at a time.
  Inside a sail run (`RUN_ID` set), a run of more than 5 files, a folder or the whole selection waits up to 3 minutes
  (`SAIL_TEST_LOCK_SECONDS`) for the machine's gate lock, which a validate of a broad selection holds, then stops with exit 2.
  On CI, or with `SAIL_TEST_SILENCE_SECONDS` set, a run that prints nothing for 600 s is stopped, after printing its
  process tree and the test file each worker was in. When no test had failed before the silence, the whole selection
  then runs once more with the same options and the run takes that result; a test that had failed, or a second silence,
  ends it with exit 1, naming the test file each worker was in. The variable's value is the limit in seconds: `0` is off, and one that is no number is 600.
- `bun run typecheck`, `bun run lint`, `bun run fix`: `tsc --noEmit`, `biome check`, and `biome check --write`.
- `bun run gate`: like `verify`, it first warns when the running Bun is not CI's pin; then typecheck, lint, then only
  the tests the branch affects, with no coverage gate. It's what the pre-push hook runs.
  `bun scripts/affected-tests.ts --list` prints the selection: each change since the merge-base with
  `origin/staging` selects its nearest tests. A changed test file selects itself; any other file selects the test files
  that reach it through imports or a path they name, such as a helper or a fixture, at the fewest steps that reach any.
  The tests further out are CI's. A change to `package.json`, `bun.lock`, `bunfig.toml`, `tsconfig.json`, `scripts/test.ts`, `test/setup.ts`
  or the coverage census, or a branch with no merge-base, affects every test, and the gate leaves those to CI. A
  prose-only change runs none. A change under sail's own `.sail/` selects a union instead: a workflow's file the tests
  that run that workflow (they name `'--workflow', '<name>'` and copy `.sail/` through `test/helpers/own-sail.ts`), a
  shared stage or lib those of the workflows that reach it, each also its own unit test, a `.md` none, and any other
  `.sail/` file (`project.yaml`, `fake/`, `memory/`) every test that copies `.sail/`.
- `bun run types`: regenerates `types/`, the SDK's committed declarations. Run it after changing `src/sdk`: `verify`
  fails while they're stale.
- `bun run golden`: regenerates the golden run in `test/fixtures/runs/` and the four views in `test/fixtures/terminal/`
  from a run of the fixture repository, then the dashboard's views in `test/fixtures/dashboard/views/`. Run it after
  changing what a run writes or what the dashboard draws: `verify` fails while they're stale.
- `bun scripts/replay-set.ts [-n <trials>]`: a set replay. It runs every replay entry of `.sail/replay/` again under the
  working tree's definition (its prompts, model aliases and workflow settings) at the commit each entry saw, `-n` times
  (1 to 20, default 1), and prints the expected agreement, the pass rate and the dollars per run, then `replay: clean`.
  It ends `replay: not clean: <reason>` with exit 1 and no score line when the estimate would pass the replay cap
  (`.sail/replay/cap.json`), the spend has passed it, or the replay cannot finish. It spends real dollars on the
  configured harness, and the script steps ask Jev through the configured adapter. `bun scripts/replay-set.ts add
  <run directory> <stage>` copies one recorded call into the set.
- `bun run pack`: packs the package from the files git doesn't ignore into a tarball. Publish that tarball (ADR-0011),
  never the checkout.
- `npm link`, then `sail --version` from any directory: puts this checkout's `sail` bin on the `PATH`. `bun link` does
  the same once `~/.bun/bin` is on the `PATH`.

## Branches and PRs

- `staging` is the base branch, and every PR targets it. `main` receives releases.
- Branch names carry the Linear issue id, as in `chore/adw-77-<slug>`. One commit per task, in Conventional Commits.
- Stage files by name: `git add <paths>`.
- `staging` is protected. Every change lands through a PR whose `verify` check is green; the head needn't contain the
  latest `staging`. CI runs the full `bun run verify` as that check, and a PR is ready only when it's green. An admin
  may merge before it finishes (`gh pr merge --admin`). The pre-push hook runs the narrow `bun run gate`, so a
  typecheck, lint or affected-test failure shows up before the push.

## Tracker

Linear, team `ADW`. Issues are `ADW-<n>`. Apply every label that fits:

- Type: `feature`, `bug`, `refactoring`
- Platform: `core`, `cli`, `dashboard`
- Source: `dogfooding`, `code-review`, `field-report`, `bug-finder` (that workflow's own)
- `groom` goes on every ticket filed into the backlog, as sail's follow-up filing does. The groom workflow judges the
  ticket, then plans one worth doing: it attaches `plan.md` and puts `planned` and `factory` on, or puts
  `open-questions` on. Groom names a ticket route first (`.sail/workflows/groom/ticket-routes.json`): a ticket that is
  prose only gets `chore`, a small bug in one named place `hotfix`, both with no plan, and any other `planned` and
  `factory`. A ticket that is real work but not the factory's (no code change, a measurement or walkthrough, another
  repository) gets `manual`: it is never planned, and waits on a person. Once a person answers in the description's `## Rulings` section, `groom` goes back on.
  A ticket too large for one pull request is split into flat tickets, each labelled `groom`, related to the original
  and blocked by the one before it; the original gets `manual`, is blocked by the last slice, and a person closes it.
- `chore` starts the chore workflow, which writes a prose-only change. Its pull request is labelled `review-light`, which
  starts the light review, where `factory` starts the full one.
- `hotfix` starts the hotfix workflow: it scouts the cause, builds a test and the smallest fix, and checks the ship
  criteria. Its pull request carries `review-light` and `hotfix`, or is a draft with no label, for a person.
- `factory` starts the factory on the plan groom attached last. A ticket with no plan attached fails the run: put
  `groom` on it instead.
- `needs-human` is what a hand-over leaves on a ticket or pull request. The scheduled `triage` workflow comments its cause
  and next step once per stop, and requeues it once when its last run failed on something transient.
- The `dependency-watch` workflow files a ticket per reachable vulnerable package, at most two a run, labelled `bug`,
  `core` and `groom`. A person merges its bump, because `package.json` and `bun.lock` are gate files.

## Vocabulary

`CONTEXT.md` is the glossary. Identifiers, event names, schemas, docs, commit messages and PR text use its terms, and
replace the synonyms each entry lists under `_Avoid_`. When a term is missing, add it to `CONTEXT.md` first, then use it.

## Standing decisions

Settled once: apply them rather than asking. A ticket's own Rulings section overrides them.

- On-disk state and config change with a clean break: the schema version goes up and the older form is refused with a
  clear message, since sail is upgraded with no run live or suspended. An optional field that older state lacks needs
  no break.
- A rule about starting a run covers every start path: `sail <ticket>`, a watched dispatch, `sail resume`, a seeded
  run and a pull-request start, each shown by a test.
- Guardrails target the agent and untrusted input. The repository's own config, environment and hand edits are
  trusted; an agent changes them only through a pull request, so a guard goes on that path.

## Tests

- Run tests with `bun run test`. Bun reads `HOME` once at startup, so `scripts/test.ts` starts `bun test` with a
  throwaway `HOME` and git identity. Plain `bun test` refuses to run.
- Anything that touches git or `HOME` runs inside `withTempRepo()` from `test/helpers/temp-repo.ts`, and passes
  `repo.env` to every spawn: Bun spawns inherit the startup environment, not a mutated `process.env`.
- Tests live under `test/`, mirroring `src/`: `test/cli/run.test.ts` tests `src/cli/index.ts`.
- `src/` modules have no import-time side effects, because `test/coverage-census.test.ts` imports every one of them.
  The bin shim `src/cli/main.ts` is the one exception.
- Type tests live in `test/types/`. Each `// @ts-expect-error TSnnnn: <why>` names the code its next line fails with,
  and `test/types/expect-error.test.ts` proves it on a temp copy, so cases import only `sail` and `sail/intakes`.
- Every `src/` file needs 80% line coverage on its own: Bun applies the threshold per file. The gate checks lines
  only: `bunfig.toml` sets the function threshold to 0, so an uncovered callback alone fails nothing. Reach the line
  threshold by testing the branch. A file that genuinely can't goes in `coveragePathIgnorePatterns` in `bunfig.toml`,
  where review sees it.

## Done means demonstrated

A change is done when its behaviour is shown at runtime, through test output, a command transcript or a log excerpt. A
clean compile or a diff that looks right is not the bar.

## Public repository

This repository is public. Design docs, ADRs and plans stay outside git, as `.gitignore` shows. Committed files, commit
messages and PR bodies name only sail and its `ADW-<n>` issues. Private projects and other trackers' tickets stay out,
including as examples in this file. A run's workspace holds a gitignored, local copy of the clone's `docs/`: read it,
cite an ADR or plan decision by its number, and never copy its private context into a committed file, a commit message
or a pull request body.

## Layout

- `src/sdk`: what a repository imports from `sail`: `workflow()`, `stage()`, `agent()`, `script()`, `intake()` and the
  run helpers. `src/sdk/intakes.ts` is `sail/intakes`, the built-in intakes.
- `src/builtins`: what ships inside sail for a repository to shadow: the shared prompt fragments so far.
- `src/engine`: loads `project.yaml`, claims a source, leases its branch, runs intake and stages, validates and
  journals.
- `src/ports`: the interfaces to outside systems: TicketSource, CodeHost, Harness, Workspace, and the optional Jev.
- `src/adapters`: at least one per port (linear, github, claude-code and pi, git-worktree, typesafe), plus a fake of each.
- `src/kinds`: step kinds, agent and script. `StepKind` is the extension point.
- `src/events`: the event bus and its consumers: `events.ndjson`, the terminal, `summary.json`.
- `src/watch`: the per-repository watcher: poll, queue, claim, and dispatch detached runs. `registry.ts` reads and writes
  the registry's repository entries.
- `src/dashboard`: reads the watcher registry, the branch leases, the queue files and run files across the machine,
  and serves the page in `src/dashboard/page/`, bundled in-process on the first `GET /`.
- `src/cli`: the `sail` command. `src/cli/main.ts` is the bin, `src/cli/commands/` holds one module per subcommand,
  and `src/cli/exit-codes.ts` holds the exit codes every command returns.
- `bin/sail`: the `sail` a script step finds first on its `PATH`: this checkout's CLI, on the Bun that runs the run.
- `schemas/`: the JSON Schemas for a run directory, `project.yaml` and a registry entry, `sail.*.v1`.
- `types/`: generated from `src/sdk` by `bun run types`. `sail check` type-checks a repository against it.
- `test/fixtures/`: `repo/` is the fixture repository, `runs/` the golden run directory, `terminal/` the golden
  terminal views, one per verbosity, `render/` the templates and their expected renders, and `dashboard/` the
  dashboard's recorded runs and queue, a folder per clone holding what its `.sail-runs/` holds. `runs/`, `terminal/`,
  `dashboard/dense/` (the busy machine, five clones and 44 runs, made by `scripts/dense-fixture.ts`),
  `dashboard/ticket/` (one ticket's four runs, made by `scripts/ticket-fixture.ts`) and `dashboard/views/` are generated by `bun run golden`; the rest is data, edited by hand when a schema or a line format
  changes.
