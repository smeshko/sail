// A deliberate fixture for the security workflow's tests: a seeded shell injection, imported by nothing.
import { execSync } from 'node:child_process';

/** Runs `echo` with a name: the name goes into a shell command line, so a `;` in it runs a second command. */
export function runLine(name) {
  const line = `echo hello ${name}`;
  return execSync(line, { encoding: 'utf8' });
}
