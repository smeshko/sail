#!/usr/bin/env -S bun --no-env-file
import { createInterface } from 'node:readline/promises';
import { stopLiveGroups } from '../engine/process';
import { run } from './index';
import { quietOnClosedPipe } from './output';
import { detectTty } from './tty';

const tty = detectTty(process.stdout, process.env);

const code = await run(process.argv.slice(2), {
  cwd: process.cwd(),
  stdout: quietOnClosedPipe(process.stdout),
  stderr: quietOnClosedPipe(process.stderr),
  onInterrupt: (handler) => {
    process.on('SIGINT', handler);
    process.on('SIGTERM', handler);
    return () => {
      process.off('SIGINT', handler);
      process.off('SIGTERM', handler);
    };
  },
  env: process.env,
  stdin: () => Bun.stdin.text(),
  ...(process.stdin.isTTY && process.stdout.isTTY
    ? {
        confirm: async (question: string) => {
          const lines = createInterface({ input: process.stdin, output: process.stdout });
          try {
            return /^y(es)?$/i.test((await lines.question(question)).trim());
          } finally {
            lines.close();
          }
        },
      }
    : {}),
  ...(tty === undefined ? {} : { tty }),
});

// A second Ctrl-C or SIGTERM while a group has its grace ends it at once, rather than ending sail and leaving it.
const hurry = () => void stopLiveGroups(0);
process.on('SIGINT', hurry);
process.on('SIGTERM', hurry);
await stopLiveGroups();

// Workflow code may still hold timers or I/O handles open after the command ends.
await Promise.all(
  [process.stdout, process.stderr].map((stream) => new Promise<void>((resolve) => stream.write('', () => resolve()))),
);
process.exit(code);
