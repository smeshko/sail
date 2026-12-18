# sail-workflows

sail's shared workflow package: the workflows and stages that more than one repository runs, laid out like a `.sail/`
(`stages/`, `workflows/`, `lib/`). A repository names it in its config's `workflowPackage: { path, version }`, and a
`.sail/` file imports it as `sail-workflows/<path>`.

- `workflows/<name>/builder.ts` builds each workflow: `factory()`, `groom()`, `reviewWorkflow()`, `reviewLight()`,
  `chore()`, `hotfix()` and `triage()`. A repository's `.sail/workflows/<name>/workflow.ts` default-exports its call,
  and its `settings.json` stays beside that file. `stages/` holds the shared stages and `lib/` what they share.
- Every builder takes `BuilderArguments` (`lib/builder.ts`): a label suffix and the labels by role, the conventions
  file, the gate command validate runs, and extra stages before or after a named step. The review builders also take
  the repository's leak check and extra reviewers. Each defaults to sail's own value.
- A script finds the package's files through `SAIL_PACKAGE` and the repository's data (its guard lists, leak scan,
  expertise and fake seeds) under the directory of `SAIL_CONFIG`.
- Each change to it raises `version`, since a run records the version and refuses a clone whose package differs.
- Every file here is a gate file: review hands a pull request that changes one to a person.
- It names no other repository. A repository's own differences go through a builder's arguments.
- A watcher run as a login service restarts when this package's module files change.
