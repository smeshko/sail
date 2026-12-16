// Reads the setting, the worth and questions checks and the judge's confirmed questions from $INPUT_SETTLE,
// $INPUT_WORTH, $INPUT_QUESTIONS and $INPUT_CONFIRMED and prints the Settled. It asks no port.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { record } = await import(pathToFileURL(join(dirname(process.env.SAIL_CONFIG), 'lib', 'jev-first.mjs')).href);
const read = (name) => JSON.parse(readFileSync(process.env[`INPUT_${name}`], 'utf8'));
console.log(
  JSON.stringify(
    record({
      settle: read('SETTLE'),
      worth: read('WORTH'),
      questions: read('QUESTIONS'),
      confirmed: read('CONFIRMED'),
    }),
  ),
);
