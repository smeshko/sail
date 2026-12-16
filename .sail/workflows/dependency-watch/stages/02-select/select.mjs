// Reads the verdicts file as a cache and chooses the fixes this run judges. It exits 0 whatever the file's state: a file
// it can't read only means every fix is judged. Prints the Selected.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { readVerdicts, select, verdictsFile } = await import(
  pathToFileURL(join(dirname(process.env.SAIL_CONFIG), 'workflows', 'dependency-watch', 'verdicts.mjs')).href
);

const read = (name) => JSON.parse(readFileSync(process.env[name], 'utf8'));
const { fixes } = read('INPUT_FIXES');
const { maxJudged, verdictDays } = read('INPUT_LIMITS');

const stored = readVerdicts(verdictsFile(process.env.SAIL_CONFIG));
const chosen = select(fixes, stored.verdicts, { maxJudged, verdictDays, now: Date.now() });
console.log(JSON.stringify({ ...chosen, verdicts: stored.state, error: stored.error }));
