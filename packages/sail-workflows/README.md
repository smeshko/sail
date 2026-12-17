# sail-workflows

sail's shared workflow package: the workflows and stages that more than one repository runs, laid out like a `.sail/`
(`stages/`, `workflows/`, `lib/`). A repository names it in its config's `workflowPackage: { path, version }`, and a
`.sail/` file imports it as `sail-workflows/<path>`.

- It holds no workflow yet: the folders are empty and `lib/builder.ts` holds only the builder argument base type.
- Each change to it raises `version`, since a run records the version and refuses a clone whose package differs.
- Every file here is a gate file: review hands a pull request that changes one to a person.
- It names no other repository. A repository's own differences go through a builder's arguments.
- A watcher run as a login service restarts when this package's module files change.
