// audit: runs `bun audit --json`, reads the lockfile, lists the tickets of every state and returns the fixes whose
// advisories no ticket names. A feed that can't be read ends `reached: false`, not an error: the next tick asks again.
import { script } from 'sail';
import { Audit } from '../../schemas';

export const audit = script('audit', {
  run: './run.sh',
  ports: ['ticket-source'],
  output: Audit,
  exitCodes: { passed: [0], failed: [] },
});
