# Security cookbook

The classes of vulnerability the `security` workflow checks. Each section is one class: `## <id>: <title>`, a `### Find`
part saying how to find it in a whole area of code, and a `### Fix` part saying how to fix it. The workflow reads this
file at run time, so a new class is a new section.

## untrusted-input: Untrusted input built into a command, path, regex, URL or prompt

### Find

Find where text written by people outside the run enters the area: ticket and pull request text, comments, labels,
branch names, file contents from a repository, a provider's answers, CLI arguments and environment variables. Follow each
value to where it is used. It is a finding when it reaches a command, a path, a regex, a URL, a query or an agent's
prompt without being wrapped as untrusted input or validated against a schema first.

### Fix

Mark the string untrusted at its schema and keep the marking up to the prompt. Validate the value against a closed set or
a strict pattern before it builds anything, and reject what doesn't match rather than repair it.

## injection: Argument and path injection

### Find

Find every `spawn`, `exec`, shell string, git argument and file path the area builds. A string handed to `sh -c` is a
finding when any part of it can come from input. An argument array is a finding when a value can start with `-` and be
read as an option, or when a path built from input can escape its directory through `..`, an absolute path or a symlink.

### Fix

Pass arguments as an array, never through a shell. Put `--` before values that are not options, resolve a path and check
it stays under its directory, and refuse symlinks that leave it.

## permissions: Permissions wider than a step needs

### Find

Find each agent or script stage and its `permissions`: write globs wider than what the step writes, command patterns
that match more than intended (`git *`, `bun *`), tools or network grants it doesn't use, and code that widens the deny
set or lets an agent change its own config, environment or guard.

### Fix

Narrow each entry to the least the step needs: exact paths, exact commands, no unused tool. Put an outward action in a
script stage, and make a guard apply to the path an agent changes things through.

## secrets: Secrets reaching a log, event, file or another host

### Find

Find where a token, key or environment value is read, and follow it: into a message, a log, an event, a result, a file
under `.sail-runs/`, a URL, a command line, or a request to a host other than its own.

### Fix

Keep a secret in the environment of the one process that needs it, send it only to its own host and header, and keep it
out of everything that is recorded. Mask what must be recorded.

## new-hosts: Requests to hosts and downloads

### Find

Find each request, download and URL the area makes or follows: its host, TLS, redirects, timeout and size limit, and what
a hostile answer can do with it, such as a path it names, a file it writes or a value it makes the code trust.

### Fix

Allow only the hosts the code needs, over TLS, with a timeout and a size limit. Treat every answer as untrusted input and
validate it before use.

## dependencies: Dependencies and what runs at install

### Find

Find each package the area imports or runs and each script it fetches: who publishes it, whether its version is pinned,
whether it runs install scripts, and whether the area runs code it downloaded without checking it.

### Fix

Pin versions, prefer what the repository already depends on, drop what is unused, and never run a downloaded script
without checking it against a known hash.
