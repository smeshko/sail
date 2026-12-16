// `sail <ticket> [--workflow <name>] [--force] [--ignore-prerequisites] [--until <stage>] [-q|-v|-vv]`: starts a run from a ticket in the
// repository sail is run from, and runs its workflow to its end, or to the stage `--until` names. The workflow is
// type-checked first, so a wrongly wired stage never runs. Every refusal is one `sail <ticket as typed>: <message>` line
// with exit code 3, or 5 for a ticket that waits on an open prerequisite, and comes before the run directory exists: the config and its adapters, the workflow, its types,
// and then what the engine refuses of the workflow and of the ticket. This module parses, hands the run's events to
// the terminal view and maps the run's status to an exit code; the run is the engine's, and so are the ticket's checks
// and, in `intake#1`, its claim. Everything the command prints during the run comes from its events.
//
// Ctrl-C or SIGTERM while the run runs stops the running call and suspends the run, and the command prints how to
// resume it. One that arrives while the run is being opened is a refusal: the ticket is as it was, and nothing exists
// to resume. Earlier still, during the type-check, it ends sail the default way; a dispatched start's is the same
// refusal.
//
// `sail run --workflow <name> [--force] [--until <stage>] [--run-id <id>]` starts a run of a scheduled workflow from a
// tick due now, with the same steps and refusals; the watcher spawns it as `sail run --workflow <name> --dispatch <run
// id> --due <dueAt>`, both flags its own and not in the usage. A ref names no tick, so `sail <ticket> --workflow <scheduled>`
// is the intake's refusal, as is `sail run --workflow <unscheduled>`.
//
// `--run-id <id>` names the run of a start by hand, as `sail run --from-run` takes it, so a caller can tell the run
// before it exists: the dashboard answers with it. The start is still `via: 'cli'` and runs every check; the id must be a
// new run of the ticket.
//
// `--dispatch <run id>` is the watcher's, and not in the usage: the run it dispatches runs under the id it minted, as
// a start `via` the watcher. So is `--head-sha <sha>`, which pins a run from a pull request to the head sha the watcher
// queued: a pull request that has moved since is refused. The positional is a ref: a ticket's key or URL, or a pull
// request's `#12`, `12` or URL, which the ticket source and the code host both read.
//
// A dispatched start runs on the `.sail/` committed at the default branch's fetched tip, read into a scratch directory
// the command removes at its end, and not on the clone's working tree; the run keeps its own copy of it, and so does
// every resume. A refusal on the way names that commit. A commit of sail's own package that holds its `types/` is also
// read for them: when its `.sail/` fails the type check here but passes against the commit's own `types/`, the running
// sail is the one that is behind, and the refusal's last line says so, for the watcher to hold on.
//
// `sail resume` takes the same steps: the helpers exported here are the ones both commands run, so they can't drift.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { BUILTINS } from '../../adapters/index';
import { recordingHarness, writeJournalKeys } from '../../adapters/recording';
import { type ResolvedAdapters, resolveAdapters } from '../../engine/adapters';
import { raiseFlag } from '../../engine/budget';
import { type Port, type ProjectConfig, type RunPort, readConfig } from '../../engine/config';
import { systemKeepAwake } from '../../engine/keep-awake';
import { findWorkflowFile } from '../../engine/load-workflow';
import { credentialValues } from '../../engine/redact';
import { runsDir } from '../../engine/run-dir';
import { type RunEnd, runWorkflow } from '../../engine/runtime';
import { findSailDir } from '../../engine/sail-dir';
import { formatIssue } from '../../engine/schemas';
import { newerSailRefusal, sailPackageName } from '../../engine/sdk-version';
import { type PackagePaths, typecheck } from '../../engine/typecheck';
import { resolveWorkflowPackage } from '../../engine/workflow-package';
import { type TerminalConsumer, terminalConsumer, type Verbosity } from '../../events/consumers/terminal';
import type { ProviderEmit, SailEvent } from '../../events/types';
import type { Harness } from '../../ports/harness';
import type { WorkspacePort } from '../../ports/workspace';
import { EXIT_INTERNAL, EXIT_REFUSED, EXIT_WAITING, type ExitCode, exitCodeFor } from '../exit-codes';
import { count, formatDiagnostic } from '../format';
import type { Io, Parsed } from '../index';
import { registerRepository } from '../registration';
import { dryRunTicket } from './dry-run';

/** Every path a command prints goes through here, relative to where the user ran it. */
export function at(io: Io, path: string): string {
  return relative(io.cwd, path) || '.';
}

/** A refusal of `command`, such as `sail resume`: prints `<command>: <message>` and returns the refused exit code. */
export function refuseAs(io: Io, command: string): (message: string) => ExitCode {
  return (message) => {
    io.stderr(`${command}: ${message}\n`);
    return EXIT_REFUSED;
  };
}

/** The verbosity `-q` and `-v` ask for: `-v` is verbose, and `-vv` or more is trace. `-q` with any `-v` refuses. */
export function verbosityOf(args: Parsed, io: Io, command: string): Verbosity | ExitCode {
  const quiet = args.values.quiet === true;
  const verbose = typeof args.values.verbose === 'number' ? args.values.verbose : 0;
  if (quiet && verbose > 0) return refuseAs(io, command)("-q and -v can't be combined");
  if (verbose >= 2) return 'trace';
  if (verbose === 1) return 'verbose';
  return quiet ? 'quiet' : 'normal';
}

/**
 * `.sail/`, found from where sail runs, its config and the adapters it names. A config or an adapter with issues prints
 * each and refuses. `only` narrows it for a command that needs less: a `.sail/` it found its own way, and the ports to
 * resolve, so no other adapter is loaded or asked for its credentials. Its `emit` receives what the adapters emit.
 */
export async function findProject<P extends Port = RunPort>(
  io: Io,
  command: string,
  only: {
    found?: { dir: string } | { refused: string };
    /** What names `found`'s `project.yaml` in a config issue, when its path would mean nothing to the user. */
    label?: string;
    /** The repository the adapters work on, when `found` is a copy of its `.sail/` elsewhere. */
    root?: string;
    ports?: readonly P[];
    emit?: ProviderEmit;
  } = {},
): Promise<{ sailDir: string; config: ProjectConfig; adapters: ResolvedAdapters<P> } | ExitCode> {
  const found = only.found ?? findSailDir(io.cwd);
  if ('refused' in found) return refuseAs(io, command)(found.refused);
  const config = readConfig(found.dir);
  const file = only.label ?? at(io, join(found.dir, 'project.yaml'));
  if ('issues' in config) {
    for (const issue of config.issues) io.stderr(`${formatIssue({ ...issue, file })}\n`);
    return EXIT_REFUSED;
  }
  const adapters = await resolveAdapters({
    sailDir: found.dir,
    ...(only.root === undefined ? {} : { root: only.root }),
    config,
    builtins: BUILTINS,
    env: io.env ?? process.env,
    ...(only.ports === undefined ? {} : { ports: only.ports }),
    ...(only.emit === undefined ? {} : { emit: only.emit }),
  });
  if ('issues' in adapters) {
    for (const issue of adapters.issues) io.stderr(`${formatIssue({ ...issue, file })}\n`);
    return EXIT_REFUSED;
  }
  return { sailDir: found.dir, config, adapters };
}

/** The `.sail/` committed at the default branch's tip, read into a scratch directory, and the project that runs on it. */
export interface CommittedProject {
  readonly project: { sailDir: string; config: ProjectConfig; adapters: ResolvedAdapters };
  readonly definitions: { sailDir: string; sha: string; port: WorkspacePort };
  /** Says whose commit a refusal is about: `(in the .sail/ committed at <sha7>)`. */
  readonly where: string;
  /** The commit's own `types/` in the scratch, when the commit is sail's own package and holds them. */
  readonly sdk?: string;
  /** Removes the scratch directory. */
  dispose(): void;
}

/** The `types/` read into `scratch`, when its `package.json` names sail's package and both declarations exist. */
function ownTypes(scratch: string): string | undefined {
  const types = join(scratch, 'types');
  if (!existsSync(join(types, 'index.d.ts')) || !existsSync(join(types, 'intakes.d.ts'))) return undefined;
  try {
    const { name } = JSON.parse(readFileSync(join(scratch, 'package.json'), 'utf8')) as { name?: unknown };
    return name === sailPackageName() ? types : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads the `.sail/` committed at the default branch's tip through the clone's Workspace port, and resolves the project
 * on it, working on the clone's repository. A refusal prints and returns its exit code, and the scratch is gone.
 */
export async function committedProject(
  io: Io,
  command: string,
  clone: { sailDir: string; adapters: ResolvedAdapters },
  signal?: AbortSignal,
): Promise<CommittedProject | ExitCode> {
  const port = clone.adapters.ports.workspace;
  const scratch = mkdtempSync(join(tmpdir(), 'sail-definitions-'));
  const dispose = () => rmSync(scratch, { recursive: true, force: true });
  try {
    const { sha } = await port.readTree(scratch, {
      paths: ['.sail', 'types', 'package.json'],
      ...(signal === undefined ? {} : { signal }),
    });
    const where = `(in the .sail/ committed at ${sha.slice(0, 7)})`;
    const sailDir = join(scratch, '.sail');
    if (!existsSync(join(sailDir, 'project.yaml'))) {
      dispose();
      return refuseAs(io, command)(`the commit holds no .sail/project.yaml ${where}`);
    }
    const project = await findProject(io, command, {
      found: { dir: sailDir },
      label: `${sha.slice(0, 7)}:.sail/project.yaml`,
      root: dirname(clone.sailDir),
    });
    if (typeof project === 'number') {
      dispose();
      return project;
    }
    const sdk = ownTypes(scratch);
    return { project, definitions: { sailDir, sha, port }, where, ...(sdk === undefined ? {} : { sdk }), dispose };
  } catch (error) {
    dispose();
    return refuseAs(
      io,
      command,
    )(`the .sail/ at the default branch's tip could not be read: ${(error as Error).message}`);
  }
}

/**
 * Type-checks what runs: the workflow's import graph, so a half-edited file elsewhere doesn't block it. Undefined when
 * it type-checks. Type errors print and refuse, and a `tsc` that can't run is internal. With `newer`, type errors are
 * checked again against that commit's own declarations; when they pass, the refusal says the definitions need a newer
 * sail, naming `clone` to pull.
 */
export async function typecheckWorkflow(
  io: Io,
  command: string,
  sailDir: string,
  workflowFile: string,
  newer?: { sdk: string; sha: string; clone: string },
  workflowPackage?: PackagePaths,
): Promise<ExitCode | undefined> {
  const packaged = workflowPackage === undefined ? {} : { package: workflowPackage };
  const types = await typecheck(sailDir, {
    files: [workflowFile],
    ...packaged,
    ...(io.tsc === undefined ? {} : { tsc: io.tsc }),
  });
  if ('internal' in types) {
    io.stderr(`${command}: could not run tsc\n${types.internal}\n`);
    return EXIT_INTERNAL;
  }
  if (types.ok) return undefined;
  for (const diagnostic of types.diagnostics) io.stderr(`${formatDiagnostic(diagnostic, (path) => at(io, path))}\n`);
  if (newer !== undefined) {
    const own = await typecheck(sailDir, {
      files: [workflowFile],
      ...packaged,
      sdk: newer.sdk,
      ...(io.tsc === undefined ? {} : { tsc: io.tsc }),
    });
    if ('ok' in own && own.ok) return refuseAs(io, command)(newerSailRefusal(newer.sha, newer.clone));
  }
  const errors = types.diagnostics.filter((diagnostic) => diagnostic.code !== '').length;
  return refuseAs(io, command)(`${count(errors, 'type error')} in ${at(io, workflowFile)}`);
}

/** Runs `body` with a signal that Ctrl-C or SIGTERM aborts. The handler is registered only while `body` runs. */
export async function interruptibly<T>(io: Io, body: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const unregister = io.onInterrupt?.(() => controller.abort());
  try {
    return await body(controller.signal);
  } finally {
    unregister?.();
  }
}

/**
 * The terminal view of a run at `verbosity`, written to stdout: coloured, with a live line, only when `io.tty` says
 * stdout is an interactive terminal. A resume passes the run's earlier events as `prior`, so the view covers the whole
 * run.
 */
export function terminalFor(
  io: Io,
  sailDir: string,
  verbosity: Verbosity,
  prior?: readonly SailEvent[],
): TerminalConsumer {
  const runs = runsDir(sailDir);
  return terminalConsumer({
    verbosity,
    write: (text) => io.stdout(text),
    ...(io.tty === undefined ? {} : { tty: io.tty }),
    runsDir: runs,
    shownRunsDir: at(io, runs),
    ...(prior === undefined ? {} : { prior }),
  });
}

/** What `--record <dir>` gives a command: the adapters with the recording harness, and the journal keys to write at the end. */
export interface Recorder {
  readonly adapters: ResolvedAdapters;
  /** Writes `journal.txt` beside the recordings, from the run's journal, whatever the run's status. */
  finish(runDir: string): void;
}

/**
 * `--record <dir>`: wraps the project's harness in a recorder (11.3 D2, D5). `dir` is relative to where sail runs and is
 * made when missing. Secrets are the environment's credentials of 8 characters or more and those sail filled from a
 * credential source, and the machine's paths are masked in the files only. Undefined without the option.
 */
export function recorded(
  args: Parsed,
  io: Io,
  project: { sailDir: string; adapters: ResolvedAdapters },
): Recorder | undefined {
  const named = args.values.record;
  if (typeof named !== 'string') return undefined;
  const dir = resolve(io.cwd, named);
  mkdirSync(dir, { recursive: true });
  const env = io.env ?? process.env;
  const roots: Record<string, string> = {
    $RUNS: runsDir(project.sailDir),
    $REPO: dirname(project.sailDir),
    $TMPDIR: env.TMPDIR ?? tmpdir(),
    ...(env.HOME === undefined ? {} : { $HOME: env.HOME }),
  };
  // The login, as a word: it names the home folder under any root, and the owner in `ls -l`, even when HOME is another.
  const names = { $USER: env.USER ?? userInfo().username };
  // Read when each harness is wrapped: a named harness adds the credentials it was filled with once it is resolved.
  const secrets = () => [...new Set([...credentialValues(env), ...credentialValues(project.adapters.credentials)])];
  const record = (inner: Harness) => recordingHarness(inner, { dir, secrets: secrets(), roots, names });
  const harness = record(project.adapters.ports.harness);
  const harnesses: ResolvedAdapters['harnesses'] = async (wanted) => {
    const named = await project.adapters.harnesses(wanted);
    if ('issues' in named) return named;
    const ports = Object.fromEntries(Object.entries(named.ports).map(([name, inner]) => [name, record(inner)]));
    return { ...named, ports };
  };
  return {
    adapters: { ...project.adapters, ports: { ...project.adapters.ports, harness }, harnesses },
    finish: (runDir) => writeJournalKeys(dir, runDir),
  };
}

/** After the terminal view's final block, prints how to resume a suspended run. Returns the status's exit code. */
export function printEnd(end: RunEnd, io: Io): ExitCode {
  if (end.status === 'suspended') {
    const raise = end.budget === undefined ? '' : ` ${raiseFlag(end.budget)}`;
    io.stdout(`resume it with: sail resume ${end.runId}${raise}\n`);
  }
  return exitCodeFor(end.status);
}

/** `sail <ticket>`: the dispatch hands it the ticket as its one positional. */
export async function runWorkflowCommand(args: Parsed, io: Io): Promise<ExitCode> {
  const [ticket = ''] = args.positionals;
  // A refusal names the ticket as it was typed: the ticket source may not even parse it.
  return startCommand(args, io, `sail ${ticket}`, 'ticket');
}

/**
 * `sail run --workflow <name>`: starts a run of a scheduled workflow from a tick, now, as the watcher does with
 * `--dispatch <run id> --due <dueAt>`, both its own. It takes `sail <ticket>`'s steps and checks.
 */
export async function runScheduledCommand(args: Parsed, io: Io): Promise<ExitCode> {
  const command = 'sail run';
  const refuse = refuseAs(io, command);
  const { dispatch, due } = args.values;
  if (typeof args.values.workflow !== 'string')
    return refuse('usage: sail run --workflow <name> [--force] [--until <stage>]');
  if (due !== undefined && dispatch === undefined) return refuse("--due needs --dispatch: it is the watcher's");
  if (typeof due === 'string' && !(Date.parse(due) >= 0 && new Date(due).toISOString() === due)) {
    return refuse(`--due '${due}' is not an ISO time such as 2026-01-31T09:00:00.000Z`);
  }
  return startCommand(args, io, command, 'tick');
}

/** What a start runs from: a ticket or pull request the command names, or a tick of the workflow it names. */
type StartFrom = 'ticket' | 'tick';

async function startCommand(args: Parsed, io: Io, command: string, from: StartFrom): Promise<ExitCode> {
  const verbosity = verbosityOf(args, io, command);
  if (typeof verbosity === 'number') return verbosity;
  const clone = await findProject(io, command);
  if (typeof clone === 'number') return clone;
  if (typeof args.values.dispatch !== 'string' || args.values['dry-run'] === true) {
    return startRun(args, io, command, verbosity, clone, from);
  }
  return interruptibly(io, async (signal) => {
    const committed = await committedProject(io, command, clone, signal);
    if (typeof committed === 'number') return committed;
    try {
      return await startRun(args, io, command, verbosity, clone, from, committed, signal);
    } finally {
      committed.dispose();
    }
  });
}

type Clone = { sailDir: string; config: ProjectConfig; adapters: ResolvedAdapters };

/**
 * Starts the run from `args`: on the clone's `.sail/`, or on `committed`, which a dispatch reads from the default branch.
 * `interrupted` is the dispatch's own signal, which the run's joins, so one that aborted during the type-check refuses it.
 */
async function startRun(
  args: Parsed,
  io: Io,
  command: string,
  verbosity: Verbosity,
  clone: Clone,
  from: StartFrom,
  committed?: CommittedProject,
  interrupted?: AbortSignal,
): Promise<ExitCode> {
  const [ticket = ''] = args.positionals;
  const due = args.values.due;
  const refuse = (message: string, waiting = false) => {
    const code = refuseAs(io, command)(committed === undefined ? message : `${message} ${committed.where}`);
    return waiting ? EXIT_WAITING : code;
  };
  const project = committed?.project ?? clone;
  const named = args.values.workflow;
  const workflow = typeof named === 'string' ? named : project.config.defaultWorkflow;
  if (workflow === undefined) return refuse('no --workflow given, and .sail/project.yaml sets no defaultWorkflow');
  const workflowFile = findWorkflowFile(project.sailDir, workflow);
  if ('refused' in workflowFile) return refuse(workflowFile.refused);
  const { until, dispatch } = args.values;
  const runId = args.values['run-id'];
  const headSha = args.values['head-sha'];
  const dry = args.values['dry-run'] === true;
  if (runId !== undefined && dispatch !== undefined) return refuse("--run-id and --dispatch can't be combined");
  if (runId !== undefined && dry) return refuse("--run-id and --dry-run can't be combined");
  if (dry && dispatch !== undefined) return refuse("--dry-run and --dispatch can't be combined");
  if (dry && headSha !== undefined) return refuse("--dry-run and --head-sha can't be combined");
  if (dry && args.values.record !== undefined) return refuse("--record and --dry-run can't be combined");
  const newer =
    committed?.sdk === undefined
      ? undefined
      : { sdk: committed.sdk, sha: committed.definitions.sha, clone: dirname(clone.sailDir) };
  const workflowPackage = resolveWorkflowPackage(project.config, dirname(clone.sailDir));
  if ('refused' in workflowPackage) return refuse(workflowPackage.refused);
  const typed = await typecheckWorkflow(
    io,
    command,
    project.sailDir,
    workflowFile.file,
    newer,
    workflowPackage.package,
  );
  if (typed !== undefined) return typed;
  if (dry) {
    const force = args.values.force === true;
    return dryRunTicket(io, command, clone, {
      workflow,
      ticket,
      force,
      ignorePrerequisites: args.values['ignore-prerequisites'] === true,
      ...(typeof until === 'string' ? { until } : {}),
    });
  }
  await registerRepository(io, command, clone);
  const recording = recorded(args, io, { sailDir: clone.sailDir, adapters: project.adapters });

  const terminal = terminalFor(io, clone.sailDir, verbosity);
  // Closed however the run ends, so a throw never leaves the live line or its timer behind.
  const end = await interruptibly(io, (signal) =>
    runWorkflow({
      secrets: credentialValues(io.env ?? process.env),
      cwd: io.cwd,
      workflow,
      ...(from === 'tick' ? { tick: typeof due === 'string' ? { dueAt: due } : {} } : { ticket }),
      force: args.values.force === true,
      ignorePrerequisites: args.values['ignore-prerequisites'] === true,
      ...(typeof until === 'string' ? { until } : {}),
      ...(typeof dispatch === 'string' ? { dispatch: { runId: dispatch } } : {}),
      ...(typeof runId === 'string' ? { runId } : {}),
      ...(typeof headSha === 'string' ? { headSha } : {}),
      ...(committed === undefined ? {} : { definitions: committed.definitions }),
      adapters: recording?.adapters ?? project.adapters,
      signal: interrupted === undefined ? signal : AbortSignal.any([interrupted, signal]),
      keepAwake: io.keepAwake ?? systemKeepAwake(io.env ?? process.env),
      consumers: [terminal],
    }).finally(() => terminal.close()),
  );
  if ('refused' in end) return refuse(end.refused, end.waitingOn !== undefined);
  recording?.finish(end.dir);
  return printEnd(end, io);
}
