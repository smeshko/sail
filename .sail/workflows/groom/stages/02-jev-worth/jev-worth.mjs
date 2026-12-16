// Reads the ticket in $INPUT_TICKET and the thresholds in $INPUT_THRESHOLDS and prints the JevFirst: whether Jev's
// answers to worth-keep and worth-stale settle the worth check. Jev unreachable is not an error: `asked` is false.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const first = await import(pathToFileURL(join(dirname(process.env.SAIL_CONFIG), 'lib', 'jev-first.mjs')).href);
const ticket = JSON.parse(readFileSync(process.env.INPUT_TICKET, 'utf8'));
const thresholds = JSON.parse(readFileSync(process.env.INPUT_THRESHOLDS, 'utf8'));
console.log(JSON.stringify(first.askFirst('worth', { ticket, thresholds, out: process.env.STAGE_OUT })));
