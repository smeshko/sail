// Writes the coverage record: one more run, with $INPUT_AREAS covered and the areas of $INPUT_KNOWN kept. Prints
// `{ recorded, path }`; with no path or a write that fails it prints `recorded: false`, says why on stderr and exits 0.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const { readRecord, recordPath, recorded, writeRecord } = await import(
  pathToFileURL(join(dirname(process.argv[1]), '..', '..', 'coverage.mjs')).href
);

const read = (name) => JSON.parse(readFileSync(process.env[name], 'utf8'));
const path = recordPath(process.env.STAGE_OUT, process.env.RUN_ID);
if (path === undefined) {
  process.stderr.write('the coverage record was not written: no runs folder above the stage output\n');
  console.log(JSON.stringify({ recorded: false, path: null }));
} else {
  try {
    writeRecord(path, recorded(readRecord(path), read('INPUT_AREAS'), read('INPUT_KNOWN')));
    console.log(JSON.stringify({ recorded: true, path }));
  } catch (error) {
    process.stderr.write(`the coverage record was not written: ${error.message}\n`);
    console.log(JSON.stringify({ recorded: false, path }));
  }
}
