// Checks every citation of the candidates in $INPUT_CANDIDATES against $WORKSPACE: the path is relative, stays inside
// the workspace (symlinks followed), is a regular file, and the line is within it. A candidate with any bad citation
// is dropped with its problems, never filed. Prints the Checked; a dropped candidate is no failure.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

const { candidates } = JSON.parse(readFileSync(process.env.INPUT_CANDIDATES, 'utf8'));
const root = realpathSync(process.env.WORKSPACE);

/** The problem with one citation, or null when its file exists in the workspace and holds its line. */
function problem({ file, line }) {
  if (isAbsolute(file)) return `${file}: an absolute path`;
  const path = resolve(root, file);
  const outside = (target) => relative(root, target).startsWith('..') || isAbsolute(relative(root, target));
  if (outside(path)) return `${file}: outside the workspace`;
  let real;
  try {
    real = realpathSync(path);
  } catch {
    return `${file}: no such file`;
  }
  if (outside(real)) return `${file}: outside the workspace`;
  if (!statSync(real).isFile()) return `${file}: not a regular file`;
  const text = readFileSync(real, 'utf8');
  const lines = text.endsWith('\n') ? text.split('\n').length - 1 : text.split('\n').length;
  if (line > lines) return `${file}: line ${line} is past its last line, ${lines}`;
  return null;
}

const kept = [];
const dropped = [];
for (const candidate of candidates) {
  const problems = candidate.evidence.map(problem).filter((each) => each !== null);
  if (problems.length === 0) kept.push(candidate);
  else dropped.push({ title: candidate.title, problems });
}
console.log(JSON.stringify({ kept, dropped }));
