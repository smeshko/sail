// Makes the trial update of each family on a copy of `package.json` and `bun.lock` in the scratch folder (or reads the
// recorded one on the fake workspace), audits again, and prints the Trial. An advisory that more than one family brings
// in and no family alone clears gets one more trial update, of those families together, after the families' own. A
// trial that fails is reported under its group and never ends the stage non-zero.
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const workflowDir = join(dirname(process.env.SAIL_CONFIG), 'workflows', 'dependency-watch');
const load = (name) => import(pathToFileURL(join(workflowDir, name)).href);
const { readAudit } = await load('advisories.mjs');
const { groupsOf, narrow, togetherOf, trialOutcome } = await load('updates.mjs');
const { readVerdicts, rememberUncleared, verdictsFile, writeVerdicts } = await load('verdicts.mjs');

const read = (name) => JSON.parse(readFileSync(process.env[name], 'utf8'));
const { fixes, reported } = read('INPUT_AUDITED');
const { verdictDays } = read('INPUT_LIMITS');

const recorded = process.env.DEPENDENCY_WATCH_RECORDED;
const lock = readFileSync(recorded ? join(recorded, 'lock.jsonc') : 'bun.lock', 'utf8');

/**
 * The recorded trial of a group, a family or a set of families tried together: its versions and its second audit, as
 * `readTrial` reads a real one.
 */
function recordedTrial(key) {
  let all;
  try {
    all = JSON.parse(readFileSync(join(recorded, 'trial.json'), 'utf8'));
  } catch (error) {
    return { error: `no recorded trial: ${error?.message ?? error}` };
  }
  const found = all?.[key];
  if (found === undefined || found === null) return { error: `no recorded trial for ${key}` };
  const second = readAudit(JSON.stringify(found.audit ?? null));
  if (!second.reached) return { error: second.error };
  return { versions: found.versions ?? {}, advisories: second.advisories };
}

/** The real trial: `bun add` on the lockfile alone in a scratch copy, then `bun audit` there. */
function liveTrial(group) {
  const cwd = mkdtempSync(join(process.env.TMPDIR ?? '/tmp', 'trial-'));
  copyFileSync('package.json', join(cwd, 'package.json'));
  copyFileSync('bun.lock', join(cwd, 'bun.lock'));
  const names = group.dependencies.map((each) => each.name);
  const add = spawnSync(
    process.execPath,
    ['add', '--exact', '--lockfile-only', '--ignore-scripts', ...names.map((name) => `${name}@latest`)],
    { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
  );
  if (add.status !== 0)
    return {
      error: `bun add ${names.join(' ')}: ${(add.stderr || add.error?.message || `exit ${add.status}`).trim()}`,
    };
  const audit = spawnSync(process.execPath, ['audit', '--json'], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const second = readAudit(audit.stdout ?? '');
  if (!second.reached) return { error: second.error };
  const manifest = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8'));
  const versions = {};
  for (const name of names)
    for (const block of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'])
      if (typeof manifest[block]?.[name] === 'string') versions[name] = manifest[block][name];
  return { versions, advisories: second.advisories };
}

const groups = groupsOf(fixes, lock);
/** A group's trial outcome; `except` is what smaller updates already cleared. */
function outcomeOf(group, except = []) {
  try {
    return trialOutcome(group, reported, recorded ? recordedTrial(group.key) : liveTrial(group), except);
  } catch (error) {
    return trialOutcome(group, reported, { error: String(error?.message ?? error) }, except);
  }
}
const singles = groups.map((group) => outcomeOf(group));
const alone = singles.flatMap((outcome) => outcome.cleared);
const outcomes = [...singles, ...togetherOf(fixes, singles).map((group) => outcomeOf(group, alone))];
const narrowed = narrow(fixes, outcomes);

let written = false;
let error = null;
if (groups.length > 0) {
  const file = verdictsFile(process.env.SAIL_CONFIG);
  const stored = readVerdicts(file);
  const next = rememberUncleared(stored.verdicts, {
    uncleared: narrowed.uncleared,
    cleared: outcomes.flatMap((outcome) => outcome.cleared),
    verdictDays,
    now: Date.now(),
    runId: process.env.RUN_ID,
  });
  if (JSON.stringify(next.verdicts) !== JSON.stringify(stored.verdicts)) {
    try {
      writeVerdicts(file, next.verdicts);
      written = true;
    } catch (failure) {
      error = String(failure?.message ?? failure);
    }
  }
}

console.log(
  JSON.stringify({
    groups: outcomes,
    fixes: narrowed.fixes,
    uncleared: [...new Set(narrowed.uncleared.map((each) => each.package))],
    untried: narrowed.untried,
    written,
    error,
  }),
);
