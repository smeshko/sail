import { parseArgs } from 'node:util';
import pkg from '../../package.json' with { type: 'json' };
import type { KeepAwake } from '../engine/keep-awake';
import type { Tty } from '../events/consumers/screen';
import { ab } from './commands/ab';
import { check } from './commands/check';
import { clean } from './commands/clean';
import { cost } from './commands/cost';
import { dashboard } from './commands/dashboard';
import { fromRun } from './commands/from-run';
import { init } from './commands/init';
import { login } from './commands/login';
import { models } from './commands/models';
import { port } from './commands/port';
import { queue } from './commands/queue';
import { resume } from './commands/resume';
import { runScheduledCommand, runWorkflowCommand } from './commands/run-workflow';
import { runs } from './commands/runs';
import { show } from './commands/show';
import { stageRun } from './commands/stage-run';
import { stop } from './commands/stop';
import { unwatch, watch } from './commands/watch';
import { EXIT_INTERNAL, EXIT_OK, EXIT_REFUSED, type ExitCode } from './exit-codes';

export interface Io {
  /** The directory the command runs from. */
  cwd: string;
  stdout(text: string): void;
  stderr(text: string): void;
  /** Calls `handler` on Ctrl+C or SIGTERM instead of exiting, until the returned function unregisters it. */
  onInterrupt?(handler: () => void): () => void;
  /** Present when stdout is an interactive terminal: colour and the live line. */
  tty?: Tty;
  /** The environment the command runs in. Falls back to `process.env` when left out. */
  env?: Readonly<Record<string, string | undefined>>;
  /** All of stdin, as text. Present when the command may read it. */
  stdin?: () => Promise<string>;
  /** The `tsc` the type-check runs. Falls back to TypeScript's own. */
  tsc?: string;
  /** What holds the machine awake while a run, or a stage run alone, is going. Falls back to `systemKeepAwake(io.env)`. */
  keepAwake?: KeepAwake;
  /** Asks a yes/no question and answers it. Present only when stdin and stdout are terminals. */
  confirm?: (question: string) => Promise<boolean>;
  /** The clock `sail cost`'s window counts back from. Falls back to `new Date()`. */
  now?: () => Date;
}

const USAGE = `sail: a software factory. A ticket goes in and a pull request comes out.

Usage:
  sail <ticket> [--workflow <name>] [--force] [--ignore-prerequisites] [--until <stage>] [--run-id <id>] [-q|-v|-vv]
                                                             Start a run from a ticket: its key, or its URL
  sail '#<pr>' [--workflow <name>] [--force] [--run-id <id>] [-q|-v|-vv]
                                                             Start a run from a pull request: #12, 12, or its URL
  sail init                                                  Write .sail/ here: a config and the editor's setup, no workflow
  sail check [--list]                                        Type-check .sail/ and list its workflows and stages
  sail login codex [--device]                                Log in to a ChatGPT subscription for pi's openai-codex models
  sail login copilot [--device]                              Log in to a GitHub Copilot subscription for pi's github-copilot models
  sail resume <run> [-q|-v|-vv]                              Resume a suspended or crashed run
  sail stop <run> [--now|--suspend]                          Stop at the next call boundary, end the running call now, or suspend the run and hold it
  sail clean <run>... | --failed [--all-repos] [--requeue|--drop]
                                                             Remove a failed run's worktree, branches and run ref, archive its run
                                                             directory, reset its ticket, and settle its queue item; --all-repos
                                                             does so for every registered repository
  sail run --workflow <name> [--force] [--until <stage>] [--run-id <id>] [-q|-v|-vv]
                                                             Start a run of a scheduled workflow now
  sail run --from-run <run> --stage <stage> [--continue] [--from-base] [--run-id <id>]
                                                             Rerun one stage on another run's earlier calls: a seeded run
  sail runs                                                  List the runs in .sail-runs/
  sail ab <run> <stage> --variant <key=value,…> [-n <trials>] [--last <K>] [--yes]
                                                             Run a stage's recorded calls again under the recorded configuration and under a variant of it, and compare
  sail ab ls                                                 List the comparisons in .sail-runs/
  sail ab show <comparison>                                  Print a stored comparison's report again
  sail cost [--since <7d|YYYY-MM-DD|today>] [--workflow <name>] [--top <n>]
                                                             Add up what the runs in .sail-runs/ cost: in all, per merged pull request, and by workflow, stage and model
  sail models [--since <7d|YYYY-MM-DD|today>]                      List the model aliases by tier and grade with their effort, price, and the sessions and cost of this repository's runs
  sail show <run> [--events|--follow|--rebuild] [-q|-v|-vv]  Show a run's calls, loops, routes and totals
  sail stage run <stage-dir> [--bind name=value]...          Run one stage in isolation
  sail dashboard [--port <n>]                                Serve every repository's runs and queues on localhost
  sail dashboard --install [--port <n>] | --restart | --uninstall
                                                             Run the dashboard as a login service (macOS), restart it, or remove it
  sail watch [<workflow>...]                                 Watch these workflows, or every watched one: start this repository's watcher, or add them to it
  sail watch --install [<workflow>...] | --install --all    Run this repository's watcher, or every registered repository's, as a login service (macOS)
  sail watch --restart [<repository>|--all]                  Restart that login service's watcher, or every one's, from any directory
  sail watch --uninstall [--all]                             Unload that login service and delete its plist
  sail watch --release-hold <harness>                        Release the usage-limit hold on a harness key, such as claude-code or pi:openai-codex, with its model keys, or on one model key, such as claude-code:claude-fable-5-2, on every watcher
  sail unwatch [<workflow>...]                               Stop watching them, or every watched one. Their runs keep running: sail stop ends one. The watcher exits when it watches none
  sail queue ls|poll <workflow>                              List a watched workflow's queue, or have its watcher poll it now
  sail queue add <workflow> <ticket> [--force]               Queue a ticket through the watcher: --force skips its checks
  sail queue requeue|drop <workflow> <item>                  Queue a parked item again, or drop it, through the watcher
  sail queue move <workflow> <item> --before|--after <item>  Move a queued item through the watcher
  sail port ticket-source get|links|attachments <ticket>     Print a ticket, its links or its attachments as JSON
  sail port ticket-source list [--state <unstarted|started|completed|canceled>] [--label <name>]
                                                             List the team's tickets by state and label, as JSON
  sail port ticket-source comment <ticket> [--body-file <path>]
                                                             Comment on a ticket, the body from the file or stdin
  sail port ticket-source update <ticket> --state <unstarted|in-progress|in-review|done|canceled>
                                                             Move a ticket to that state
  sail port ticket-source create --title <text> [--label <name>]... [--body-file <path>]
                                                             File a new ticket, the description from the file or stdin
  sail port ticket-source add-label|remove-label <ticket> <label>
                                                             Add the team's label to a ticket, or remove it
  sail port ticket-source relate <ticket> --kind <related|blocks|duplicate> --to <ticket>
                                                             Relate a ticket to another; a duplicate is closed
  sail port ticket-source edit <ticket> [--title <text>] [--body-file <path>]
                                                             Set a ticket's description from the file or stdin, and its title
  sail port ticket-source attach <ticket> --file <path> [--title <text>] [--content-type <type>]
                                                             Upload a file and attach it to a ticket
  sail port ticket-source download <ticket> [--out <dir>]    Download the files a ticket hosts into a directory
  sail port codehost <operation> [arguments]                 Run a code host operation: sail port codehost lists them
  sail port jev ask [--model <id>] [--body-file <path>]      Ask Jev the questions in a JSON body; typed answers on stdout
  sail port render --untrusted --source <text> [--inline]    Wrap stdin as untrusted input
  sail port render --untrusted --each [--inline]             Wrap each passage of a JSON array on stdin; a JSON array out
  sail --version                                             Print the version
  sail --help                                                Print this help

Starting a run from a ticket:
  --force          Runs a ticket that is not designated, not in a pick-up state, or whose workflow's live and held runs fill its maxConcurrentRuns, and records which check it overrode; a pull request that is unlabelled, closed or a draft
  --ignore-prerequisites  Runs a ticket that waits on a prerequisite that is not Done or Canceled; without it the start exits 5
  --until <stage>  Stops the run after that stage's first call, suspended: sail resume takes it to its end
  --dry-run        Runs every check a start runs and prints the roster it would freeze; writes nothing
  --record <dir>   Writes each agent session to <dir> as a recording; sail resume takes it too

Resuming a run:
  --raise-budget <usd>       Adds that many dollars to the run's budget, for a run suspended over it
  --raise-minutes <minutes>  Adds that many minutes to the run's budget

A seeded run:
  --continue  Runs the rest of the workflow after the stage, not just the stage
  --from-base Starts the workspace at the source run's base, not from the commits it made
  --run-id    Names the new run (also of sail <ticket>), ready to be told before it exists: <ticket key>-<26 Crockford characters>, of no existing run

A comparison:
  --variant   What side B changes of the stage's agent step: model=<alias>, effort=<low|medium|high|xhigh|max>, tools=+<Name> or tools=-<Name> (repeatable), prompt=<file>, joined with commas
  -n          Trials a side for each call (default 5, at most 50)
  --last      Compares the stage's last K calls (default 1)
  --yes       Starts without asking; off a terminal it is required

Output of a run and a resume:
  -q, --quiet    Only the run's start, its errors and the final block
  -v, --verbose  Adds contract details, routes and every script's output tail; -vv prints every event
`;

interface OptionSpec {
  type: 'boolean' | 'string';
  multiple?: boolean;
  short?: string;
}

/** What a command takes: its options by name, and the most positionals it accepts. */
export interface CommandSpec {
  options: Readonly<Record<string, OptionSpec>>;
  positionals: number;
  command: Command;
}

/**
 * A command's arguments, parsed against its spec. A `multiple` option is a list, in the order given, and a `multiple`
 * boolean the number of times it was given.
 */
export interface Parsed {
  values: Record<string, boolean | number | string | string[]>;
  positionals: string[];
}

/** A command gets the arguments after its name, already parsed against its spec. */
export type Command = (args: Parsed, io: Io) => ExitCode | Promise<ExitCode>;

/**
 * Parses a command's arguments against its spec. `parseArgs` runs lenient and hands back tokens, so every refusal is
 * sail's own words rather than Bun's.
 */
export function parseCommandArgs(
  args: readonly string[],
  spec: Pick<CommandSpec, 'options' | 'positionals'>,
): Parsed | { refused: string } {
  const { tokens } = parseArgs({
    args: [...args],
    options: spec.options,
    strict: false,
    tokens: true,
    allowPositionals: true,
  });
  const parsed: Parsed = { values: {}, positionals: [] };
  for (const token of tokens) {
    if (token.kind === 'option-terminator') continue;
    if (token.kind === 'positional') {
      if (parsed.positionals.length === spec.positionals) return { refused: `unknown argument '${token.value}'` };
      parsed.positionals.push(token.value);
      continue;
    }
    const option = Object.hasOwn(spec.options, token.name) ? spec.options[token.name] : undefined;
    if (option === undefined) return { refused: `unknown argument '${token.rawName}'` };
    if (option.type === 'boolean') {
      if (token.value !== undefined) return { refused: `option '--${token.name}' takes no value` };
      // A `multiple` boolean counts: `-vv` is 2.
      const previous = parsed.values[token.name];
      parsed.values[token.name] = option.multiple ? (typeof previous === 'number' ? previous : 0) + 1 : true;
      continue;
    }
    if (token.value === undefined) return { refused: `option '--${token.name}' needs a value` };
    const previous = parsed.values[token.name];
    parsed.values[token.name] = option.multiple
      ? [...(Array.isArray(previous) ? previous : []), token.value]
      : token.value;
  }
  return parsed;
}

const help: Command = (_, io) => {
  io.stdout(USAGE);
  return EXIT_OK;
};

const version: Command = (_, io) => {
  io.stdout(`${pkg.version}\n`);
  return EXIT_OK;
};

const bare = (command: Command): CommandSpec => ({ options: {}, positionals: 0, command });

/** How much of a run `sail <ticket>`, `sail resume` and `sail show --events` print: `-q`, or `-v` given once or twice. */
const VERBOSITY_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  quiet: { type: 'boolean', short: 'q' },
  verbose: { type: 'boolean', short: 'v', multiple: true },
};

/** Each command, with what it takes. Anything else after its name is refused. */
const commands = new Map<string, CommandSpec>([
  [
    'ab',
    {
      options: {
        variant: { type: 'string' },
        n: { type: 'string', short: 'n' },
        last: { type: 'string' },
        yes: { type: 'boolean' },
      },
      positionals: 2,
      command: ab,
    },
  ],
  ['check', { options: { list: { type: 'boolean' } }, positionals: 0, command: check }],
  [
    'dashboard',
    {
      options: {
        port: { type: 'string' },
        install: { type: 'boolean' },
        uninstall: { type: 'boolean' },
        restart: { type: 'boolean' },
        // The installed login service's: it also stops itself, exiting 6, once sail's code (`src/`, `schemas/`, `package.json` or `bun.lock`) changes. Not in USAGE.
        service: { type: 'boolean' },
      },
      positionals: 0,
      command: dashboard,
    },
  ],
  ['init', bare(init)],
  ['login', { options: { device: { type: 'boolean' } }, positionals: 1, command: login }],
  [
    'resume',
    {
      options: {
        ...VERBOSITY_OPTIONS,
        record: { type: 'string' },
        'raise-budget': { type: 'string' },
        'raise-minutes': { type: 'string' },
      },
      positionals: 1,
      command: resume,
    },
  ],
  [
    'run',
    {
      options: {
        'from-run': { type: 'string' },
        'run-id': { type: 'string' },
        stage: { type: 'string' },
        continue: { type: 'boolean' },
        'from-base': { type: 'boolean' },
        workflow: { type: 'string' },
        force: { type: 'boolean' },
        until: { type: 'string' },
        record: { type: 'string' },
        // The watcher's: the run id it minted for the tick it dispatches, and when the tick fell due. Not in USAGE.
        dispatch: { type: 'string' },
        due: { type: 'string' },
        ...VERBOSITY_OPTIONS,
      },
      positionals: 0,
      command: runCommand,
    },
  ],
  ['runs', bare(runs)],
  [
    'cost',
    {
      options: { since: { type: 'string' }, workflow: { type: 'string' }, top: { type: 'string' } },
      positionals: 0,
      command: cost,
    },
  ],
  ['models', { options: { since: { type: 'string' } }, positionals: 0, command: models }],
  [
    'show',
    {
      options: {
        events: { type: 'boolean' },
        follow: { type: 'boolean' },
        rebuild: { type: 'boolean' },
        ...VERBOSITY_OPTIONS,
      },
      positionals: 1,
      command: show,
    },
  ],
  ['stage', { options: { bind: { type: 'string', multiple: true } }, positionals: 2, command: stageRun }],
  [
    'port',
    {
      options: {
        untrusted: { type: 'boolean' },
        source: { type: 'string' },
        inline: { type: 'boolean' },
        each: { type: 'boolean' },
        base: { type: 'string' },
        head: { type: 'string' },
        title: { type: 'string' },
        'body-file': { type: 'string' },
        draft: { type: 'boolean' },
        ticket: { type: 'string' },
        label: { type: 'string', multiple: true },
        method: { type: 'string' },
        'expected-head-sha': { type: 'string' },
        state: { type: 'string' },
        file: { type: 'string' },
        'content-type': { type: 'string' },
        kind: { type: 'string' },
        to: { type: 'string' },
        model: { type: 'string' },
        out: { type: 'string' },
        save: { type: 'string' },
      },
      positionals: 4,
      command: port,
    },
  ],
  [
    'watch',
    {
      options: {
        'release-hold': { type: 'string' },
        // The installed login service's: it also stops itself, exiting 6, once sail's code (`src/`, `schemas/`, `package.json` or `bun.lock`) changes, or the workflow package its clone names does (its path, version or module files). Not in USAGE.
        service: { type: 'boolean' },
        install: { type: 'boolean' },
        uninstall: { type: 'boolean' },
        restart: { type: 'boolean' },
        all: { type: 'boolean' },
      },
      positionals: Number.POSITIVE_INFINITY,
      command: watch,
    },
  ],
  ['unwatch', { options: {}, positionals: Number.POSITIVE_INFINITY, command: unwatch }],
  [
    'queue',
    {
      options: { force: { type: 'boolean' }, before: { type: 'string' }, after: { type: 'string' } },
      positionals: 3,
      command: queue,
    },
  ],
  [
    'clean',
    {
      options: {
        failed: { type: 'boolean' },
        'all-repos': { type: 'boolean' },
        requeue: { type: 'boolean' },
        drop: { type: 'boolean' },
      },
      positionals: Number.POSITIVE_INFINITY,
      command: clean,
    },
  ],
  ['stop', { options: { now: { type: 'boolean' }, suspend: { type: 'boolean' } }, positionals: 1, command: stop }],
  ['--help', bare(help)],
  ['-h', bare(help)],
  ['--version', bare(version)],
]);

/** `sail run`: a scheduled workflow's start by hand with `--workflow`, else a seeded run, whose own usage refusal names both. */
async function runCommand(args: Parsed, io: Io): Promise<ExitCode> {
  const named = args.values.workflow !== undefined;
  if (args.values['from-run'] !== undefined && named) {
    return refuse(io, "sail run: --workflow and --from-run can't be combined");
  }
  return named ? runScheduledCommand(args, io) : fromRun(args, io);
}

/** `sail <ticket>`: what starts a run. The ticket is its one positional, so it is parsed with the options after it. */
const TICKET: CommandSpec = {
  options: {
    workflow: { type: 'string' },
    force: { type: 'boolean' },
    'ignore-prerequisites': { type: 'boolean' },
    until: { type: 'string' },
    'dry-run': { type: 'boolean' },
    record: { type: 'string' },
    // The watcher's: the run id it minted for the run it dispatches. Not in USAGE.
    dispatch: { type: 'string' },
    // Names the run: a caller that wants to find it, as the dashboard does.
    'run-id': { type: 'string' },
    // The watcher's too: the head sha the pull request it dispatches was queued at. Not in USAGE.
    'head-sha': { type: 'string' },
    ...VERBOSITY_OPTIONS,
  },
  positionals: 1,
  command: runWorkflowCommand,
};

const refuse = (io: Io, message: string): ExitCode => {
  io.stderr(`sail: ${message}\nRun 'sail --help' for usage.\n`);
  return EXIT_REFUSED;
};

/**
 * Runs the command the first argument names. A first argument that names none and doesn't read as an option is the
 * ticket a run starts from, so a mistyped command is refused as one the ticket source doesn't know.
 */
export async function run(argv: readonly string[], io: Io): Promise<ExitCode> {
  const [first, ...rest] = argv;
  const named = first === undefined ? bare(help) : commands.get(first);
  if (named === undefined && first?.startsWith('-')) return refuse(io, `unknown argument '${first}'`);
  const entry = named ?? TICKET;
  const args = parseCommandArgs(named === undefined ? argv : rest, entry);
  if ('refused' in args) return refuse(io, args.refused);
  try {
    return await entry.command(args, io);
  } catch (error) {
    // Anything a command throws is a bug in sail, never a refusal: report it and exit 4, not an unhandled rejection.
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error && error.stack !== undefined ? `${error.stack}\n` : '';
    io.stderr(`sail: internal error: ${message}\n${stack}`);
    return EXIT_INTERNAL;
  }
}
