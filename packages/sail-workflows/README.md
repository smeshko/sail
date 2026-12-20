# sail-workflows

sail's shared workflow package: the workflows and stages that more than one repository runs, laid out like a `.sail/`
(`stages/`, `workflows/`, `lib/`). A repository names it in its config's `workflowPackage: { path, version }`, and a
`.sail/` file imports it as `sail-workflows/<path>`.

- `workflows/<name>/builder.ts` builds each workflow: `factory()`, `groom()`, `reviewWorkflow()`, `reviewLight()`,
  `respond()`, `chore()`, `hotfix()` and `triage()`. A repository's `.sail/workflows/<name>/workflow.ts` default-exports its call,
  and its `settings.json` stays beside that file. `stages/` holds the shared stages and `lib/` what they share.
- Every builder takes `BuilderArguments` (`lib/builder.ts`): a label suffix and the labels by role, the conventions
  file, the gate command validate runs, the tracker's key prefix, the paths a hotfix may not change, the base branch,
  the test commands agents may run, the commands they may not, and extra stages before or after a named step. The review builders also take the repository's leak check and extra reviewers. Each
  defaults to sail's own value.
- A script finds the package's files through `SAIL_PACKAGE` and the repository's data (its guard lists, leak scan,
  expertise and fake seeds) under the directory of `SAIL_CONFIG`.
- Each change to it raises `version`, since a run records the version and refuses a clone whose package differs.
- Every file here is a gate file: review hands a pull request that changes one to a person.
- It names no other repository. A repository's own differences go through a builder's arguments.
- A watcher run as a login service restarts when this package's module files change.

## Using the package in another repository

Install a snapshot from a sail checkout with `bun scripts/install-workflow-package.ts`: it writes
`~/.sail/packages/sail-workflows@<version>/`. Point the repository's `.sail/project.yaml` at it, and keep the files
every builder's stages read:

```yaml
conventions: [CLAUDE.md]
# The absolute path of the snapshot, or one relative to the repository.
workflowPackage: { path: <home>/.sail/packages/sail-workflows@1.7.0, version: 1.7.0 }
```

- `.sail/memory/groom.yaml` and `.sail/memory/review.yaml`, each `entries: []` to start.
- `.sail/workflows/<name>/settings.json` beside each `workflow.ts`: copy sail's.
- Optional: `.sail/lib/gate-files.mjs` (a repository without one has no gate file), `.sail/expertise/` (criteria).

Each `.sail/workflows/<name>/workflow.ts` is one call; `test/fixtures/app-repo/` is a worked example:

```ts
import { factory } from 'sail-workflows/workflows/factory/builder';

export default factory({
  labelSuffix: 'app',
  gate: 'npm test',
  conventions: 'CLAUDE.md',
  tracker: null,
  base: 'main',
  testCommands: ['npm test *', 'npm run test *'],
});
```

The other builders take the same arguments: `groom()` (`workflows/groom/builder`, also `labelGroups` and `moveReady`),
`reviewWorkflow()` and `reviewLight()` (also `leakCheck`, `reviewers` and `merge`), `respond()` (also `people`, and a
`settings.json` holding `clearYes`), `chore()`, `hotfix()` and `triage()`.

| Argument | Default | |
| --- | --- | --- |
| `labelSuffix` | none | joined to every label with a dash |
| `labels` | each role's name | `factory`, `groom`, `chore`, `hotfix`, `review-light`, `planned`, `manual`, `open-questions`, `groomed`, `needs-human`, `respond` |
| `gate` | `bun run gate` | validate's command, run alone by `sh -c`: no selection, lock or rerun |
| `conventions` | `AGENTS.md` | the one conventions file every agent call is given |
| `tracker` | `ADW` | the `<prefix>-<n>` keys committed text may name; `null` drops the rule |
| `shipExcluded` | sail's list | hotfix: the paths it may not change, each `{ path, why }` |
| `base` | `staging` | the branch pull requests go into: opened into, synced from, validated and kept against, named in prompts |
| `testCommands` | none | command patterns agents may run though `npm` and `npx` are denied, such as `npm test *` |
| `deny` | none | command patterns no agent may run beyond `lib/permissions.ts`'s, such as `scripts/deploy.sh *` |
| `stages` | none | `{ before, after }`: extra stages by the step they go around |
| `labelGroups` | sail's | groom: the labels a groomed ticket carries, `{ type, platform, source }`: one type, one platform, at most one source. A `labels` action naming any other is held back |
| `moveReady` | off | groom: a ticket left ready for work (`routed` or `planned`) moves from an unstarted state, a backlog one included, to the team's unstarted state, such as Todo. A held, manual, open-questions, canceled or started ticket stays where it is |
| `leakCheck`, `reviewers` | none | review: a leak-check stage, and extra reviewers made with `reviewer()` |
| `people` | everyone | respond: the logins whose pull request comments are asks. Give it on a repository anyone may comment on |
| `merge` | `true` | review: `false` leaves the merge to a person. A review with nothing open comments, swaps its label for `reviewed` and completes |

Create the labels the workflows use, each with the suffix: the roles above, and `reviewed` with `merge: false`. A gate, conventions file or tracker other
than sail's gives the prompts a generic wording that names them, in place of sail's tooling.

Agents run under `lib/permissions.ts`, which denies `npm *` and `npx *`: installs, publishes and packages fetched on the
fly. `testCommands` takes exactly the patterns it names back out of that list, through each agent call's `allow`, so
`['npm test *', 'npm run test *']` lets an agent run `npm test -- tests/a.test.js` while `npm install`, `npm publish`
and `npx` stay denied. A pattern matches a command's words, and a trailing ` *` also matches none.

`deny` adds the patterns it names to every agent call's deny list, through the call's `deny`, for the commands only the
repository knows reach outside the run, such as a deploy script: `['*deploy.sh *']` refuses `./scripts/deploy.sh` and
`bash scripts/deploy.sh` alike. A test command that matches one takes it back out. The cloud CLIs (`firebase`,
`gcloud`, `gsutil`) are denied in every repository. A pattern matches what the agent types, not what a script it runs
calls in turn, so the account a run works under should hold no credential a denied command would need.

Known limits:

- The review shows no demonstration outside sail: the demonstrate agent drives sail's demo harness, so groom plans
  `Surface: none`.
- chore's prose rule and hotfix's ship criteria read sail's
  layout (`test/`, `src/`); propose-memory reads the repository's `.sail/lib/leak-scan.mjs`.
- `sail stage run` runs only a stage under `.sail/`, not one of the package.
