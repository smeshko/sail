// Polls `sail port codehost checks` until every check on $INPUT_HEADSHA has passed or been skipped, then merges with
// `--expected-head-sha`. A pull request with no checks at all is merged once a few reads have found none, since CI may
// not have registered its run yet. A head the host reports that $INPUT_HEADSHA descends from is the host not having
// caught up with the push, so it is read again for a while; any other head has moved. Failed checks are rerun once, to
// rule out a flake. Still red, it saves each failed check's whole log under $STAGE_OUT/check-logs/ and hands them back
// to the workflow as a retry, `checks`: a log holding a failing test or a file under bunfig.toml's line threshold
// leads with the Bun version CI ran, each failing test with its file and the errors above it, then each file under the
// line threshold, then the log's tail. A head that conflicts with its base, probed before the first read and on every
// read with no checks, since a host runs no CI on a conflicting pull request, is a retry too, `base`, as is a merge the
// host rejects. On the last try ($INPUT_LASTTRY), a retry, a moved head, a refused merge, the time running out or a
// reason in $INPUT_BLOCKED instead comments why, swaps the label in $INPUT_LABEL for needs-human and exits 1. A merge
// after anything in $INPUT_LANDING, or after a rerun, comments what it took. Prints the Merged.
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const read = (name) => readFileSync(process.env[name], 'utf8');
const pr = JSON.parse(read('INPUT_PR'));
const headSha = read('INPUT_HEADSHA').trim();
const label = read('INPUT_LABEL').trim();
const lastTry = JSON.parse(read('INPUT_LASTTRY'));
const landing = JSON.parse(read('INPUT_LANDING'));
const blocked = process.env.INPUT_BLOCKED ? read('INPUT_BLOCKED').trim() : null;
const { needsHuman } = await import(join(process.env.SAIL_PACKAGE, 'lib', 'repository.mjs'));
const NEEDS_HUMAN = needsHuman();
// On fake ports the checks are scripted, so there's nothing to wait for.
const fake = /codeHost:\s*\{\s*use:\s*fake/.test(readFileSync(process.env.SAIL_CONFIG, 'utf8'));
const intervalMs = fake ? 100 : 30_000;
const emptyReads = fake ? 2 : 10;
// GitHub can report the old head for seconds after a push: two minutes of quicker reads before giving up on it.
const lagMs = fake ? 100 : 5_000;
const lagReads = fake ? 3 : 24;
// CI's `verify` may take its whole 60-minute timeout, and a timed_out one is rerun once: both, with room to queue.
const waitMinutes = 125;
const deadline = Date.now() + waitMinutes * 60_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rerun = [];
const { failingTests, failures, bunVersion, coverageGaps, lineThreshold } = await import(
  join(process.env.SAIL_PACKAGE, 'lib/test-failures.mjs')
);

/** Runs `sail port codehost …`: its parsed last line, or the error it printed. */
function port(args) {
  const result = spawnSync('sail', ['port', 'codehost', ...args], { encoding: 'utf8' });
  if (result.status !== 0) return { error: (result.stderr || `exit ${result.status}`).trim() };
  return { answer: JSON.parse(result.stdout.trim().split('\n').at(-1)) };
}

/** The `bun-version:` pinned in the workspace's verify workflow, or undefined. */
function pinnedBun() {
  try {
    return /bun-version:\s*(\S+)/.exec(readFileSync(join('.github', 'workflows', 'verify.yml'), 'utf8'))?.[1];
  } catch {
    return undefined;
  }
}

/** The line-coverage threshold in the workspace's bunfig.toml, or undefined when it can't be read or sets none. */
function threshold() {
  try {
    return lineThreshold(readFileSync('bunfig.toml', 'utf8'));
  } catch {
    return undefined;
  }
}

/**
 * A failed check's log for the fix: `tail` as it is, or, when `whole` holds a failing test or a file under the line
 * threshold, led by what reproduces it.
 */
function feedback(whole, tail) {
  const tests = failingTests(whole, { unfiled: true });
  const limit = threshold();
  const gaps = limit === undefined ? undefined : coverageGaps(whole, limit);
  if (tests.length === 0 && gaps === undefined) return tail;
  const logged = bunVersion(whole);
  const version = logged ?? pinnedBun();
  const source = logged === undefined ? 'the verify.yml pin' : 'from the log';
  return [
    version === undefined ? '' : `CI ran Bun ${version} (${source}).`,
    tests.length === 0
      ? ''
      : `Failing tests:\n${tests.map((each) => `${each.file ?? '(file unknown)'}: ${each.test}`).join('\n')}`,
    failures(whole) ?? '',
    gaps ?? '',
    `The log's tail:\n${tail}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Runs git in the workspace: its exit code and trimmed stdout. */
function git(...args) {
  const result = spawnSync('git', args, { encoding: 'utf8' });
  return { code: result.status, out: (result.stdout ?? '').trim(), err: (result.stderr ?? '').trim() };
}

/** The base's tip, fetched from `origin` when the workspace has one, as sync-base does, else the host's base sha. */
function baseTip() {
  const { answer, error } = port(['get-pull-request', String(pr.number)]);
  if (error) return { error };
  if (git('remote', 'get-url', 'origin').code !== 0) return { sha: answer.baseSha };
  const fetched = git('fetch', 'origin', `refs/heads/${answer.base}`);
  if (fetched.code !== 0) return { error: fetched.err };
  return { sha: git('rev-parse', 'FETCH_HEAD').out };
}

/** The paths merging the base into the head would leave conflicted, probed with no checkout touched: none when clean. */
function conflicts() {
  const tip = baseTip();
  if (tip.error) {
    process.stderr.write(`the base could not be read, so it was not probed: ${tip.error}\n`);
    return [];
  }
  const probe = git('merge-tree', '--write-tree', '--name-only', headSha, tip.sha);
  if (probe.code === 0) return [];
  if (probe.code !== 1) {
    process.stderr.write(`probing the base failed: ${probe.err || `exit ${probe.code}`}\n`);
    return [];
  }
  // The tree's id, then the conflicted paths up to a blank line, then git's messages.
  const lines = probe.out.split('\n').slice(1);
  const end = lines.indexOf('');
  return lines.slice(0, end === -1 ? undefined : end);
}

/** Hands a conflict with the base back as a `base` retry, when the head has one. */
function probeBase() {
  const conflicted = conflicts();
  if (conflicted.length > 0) retry('base', `it conflicts with its base in ${conflicted.join(', ')}`);
}

/** What this landing took, as the comment's bullets: the workflow's, then the rerun. */
function taken() {
  const lines = [...landing];
  if (rerun.length > 0) lines.push(`reran ${rerun.join(', ')} once`);
  return lines.map((line) => `- ${line}`).join('\n');
}

/** Comments `text` on the pull request, saying so on stderr when it can't. */
function comment(text) {
  const body = join(process.env.STAGE_OUT, 'landing.md');
  writeFileSync(body, text);
  const commented = port(['comment', String(pr.number), '--body-file', body]);
  if (commented.error) process.stderr.write(`the comment failed: ${commented.error}\n`);
}

/** Comments why the merge didn't happen, takes the label off, prints the Merged and exits 1. */
function fail(reason) {
  process.stderr.write(`${reason}\n`);
  const tried = landing.length + rerun.length > 0 ? `\n\nBefore that, the review:\n\n${taken()}\n` : '\n';
  comment(
    `## sail review\n\nNot merged: ${reason}${tried}\nThe \`${label}\` label is off and \`${NEEDS_HUMAN}\` is on: this pull request needs a human.\n`,
  );
  const unlabelled = port(['remove-label', String(pr.number), label]);
  if (unlabelled.error) process.stderr.write(`removing the label failed: ${unlabelled.error}\n`);
  const labelled = port(['add-label', String(pr.number), NEEDS_HUMAN]);
  if (labelled.error) process.stderr.write(`adding ${NEEDS_HUMAN} failed: ${labelled.error}\n`);
  console.log(JSON.stringify({ merged: false, sha: null, reason, retry: null, failed: [], rerun }));
  process.exit(1);
}

/** Hands `retry` back to the workflow, which fixes it and calls merge again: the last try fails instead. */
function retry(kind, reason, failed = []) {
  if (lastTry) fail(reason);
  process.stderr.write(`${reason}: handed back to the workflow\n`);
  console.log(JSON.stringify({ merged: false, sha: null, reason, retry: kind, failed, rerun }));
  process.exit(0);
}

if (blocked !== null) fail(blocked);
probeBase();

let empty = 0;
let lagging = 0;
for (;;) {
  if (Date.now() > deadline) fail(`its checks were still pending after ${waitMinutes} minutes`);
  const { answer, error } = port(['checks', String(pr.number)]);
  if (error) fail(`its checks could not be read: ${error}`);
  if (answer.headSha !== headSha) {
    const shown = answer.headSha.slice(0, 7);
    if (git('merge-base', '--is-ancestor', answer.headSha, headSha).code !== 0) {
      fail(`its head moved to ${shown} during the review`);
    }
    if (++lagging > lagReads) fail(`the host still shows ${shown} as its head, not the pushed ${headSha.slice(0, 7)}`);
    process.stderr.write(`the host still shows ${shown}, behind the pushed ${headSha.slice(0, 7)}: reading again\n`);
    await sleep(lagMs);
    continue;
  }
  const failed = answer.checks.filter((check) => check.status === 'failed');
  if (failed.length > 0 && rerun.length === 0) {
    const again = port(['rerun-checks', String(pr.number)]);
    if (again.error) process.stderr.write(`the rerun failed: ${again.error}\n`);
    else if (again.answer.rerun.length > 0) {
      rerun.push(...again.answer.rerun);
      process.stderr.write(`checks failed, rerun once: ${rerun.join(', ')}\n`);
      await sleep(intervalMs);
      continue;
    }
  }
  if (failed.length > 0) {
    const logs = failed.map((check) => {
      const save = join(process.env.STAGE_OUT, 'check-logs', `${check.name.replace(/[^\w.-]+/g, '-')}.log`);
      const log = port(['check-log', String(pr.number), check.name, '--save', save]);
      if (log.error) return { name: check.name, url: check.url ?? null, log: `no log: ${log.error}` };
      let whole = log.answer.log;
      try {
        whole = readFileSync(save, 'utf8');
      } catch {}
      return { name: check.name, url: check.url ?? null, log: feedback(whole, log.answer.log) };
    });
    retry('checks', `checks failed: ${failed.map((check) => check.url ?? check.name).join(', ')}`, logs);
  }
  const pending = answer.checks.filter((check) => check.status === 'pending');
  process.stderr.write(`checks: ${answer.checks.length - pending.length}/${answer.checks.length} done\n`);
  if (answer.checks.length > 0 && pending.length === 0) break;
  if (answer.checks.length === 0) probeBase();
  if (answer.checks.length === 0 && ++empty >= emptyReads) break;
  await sleep(intervalMs);
}

for (let tries = 1; ; tries++) {
  const { answer, error } = port(['merge', String(pr.number), '--method', 'merge', '--expected-head-sha', headSha]);
  if (error) retry('base', `the host rejected the merge: ${error}`);
  if (answer.state === 'merged') {
    if (landing.length + rerun.length > 0) comment(`## sail review\n\nMerged after the review:\n\n${taken()}\n`);
    console.log(JSON.stringify({ merged: true, sha: answer.sha, reason: 'merged', retry: null, failed: [], rerun }));
    process.exit(0);
  }
  if (answer.state === 'refused' || tries >= 10) fail(`the merge was ${answer.state}: ${answer.reason}`);
  process.stderr.write(`merge pending: ${answer.reason}\n`);
  await sleep(intervalMs);
}
