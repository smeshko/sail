// `sail check` on this repository's own `.sail/`, which `bun run verify` doesn't otherwise run: a stage that reaches a
// port it doesn't name is refused only there (ADW-648).
import { expect, test } from 'bun:test';
import { nouls, writeOwnSail } from '../helpers/own-sail';
import { runCaptured } from '../helpers/run-captured';
import { withTempRepo } from '../helpers/temp-repo';

test("sail check passes on the repository's own .sail/, with a Jev adapter and without one", async () => {
  for (const options of [{}, { jev: nouls({}) }]) {
    await withTempRepo(async (repo) => {
      writeOwnSail(repo, options);
      const { code, stderr } = await runCaptured(['check', '--list'], repo.dir, { env: repo.env });
      expect({ code, stderr }).toEqual({ code: 0, stderr: '' });
    });
  }
}, 120_000);
