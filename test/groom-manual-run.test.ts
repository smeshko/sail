// sail's own `groom` workflow, end to end through the CLI on the fakes: `sail FAKE-2 --workflow groom` in a temporary
// repository that holds a copy of the repository's own `.sail/`, its ports all fake (.sail/fake/*.json). The other parts are
// `test/groom-*-run.test.ts`, which share `test/helpers/groom-fixture.ts`.
// This part covers label groups, manual rulings and epics.
import { expect, test } from 'bun:test';
import { EXIT_OK } from '../src/cli/exit-codes';
import { readJournal } from '../src/engine/journal';
import { edit } from './helpers/fixture';
import {
  fakeTicket,
  GROOM_RUN,
  labelEvents,
  lastComment,
  onlyRun,
  reseed,
  writeGroomRepo,
} from './helpers/groom-fixture';
import { runCaptured } from './helpers/run-captured';
import { withTempRepo } from './helpers/temp-repo';

test("groom sets the ticket's labels: one of each group, taking off the group's others and keeping the rest", async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    edit(sailDir, 'fake/tickets.json', '"labels": ["groom"]', '"labels": ["groom", "bug", "core", "epic"]');
    repo.git('commit', '-am', 'FAKE-2 carries labels');
    reseed(sailDir, 'decide', (output) => {
      output.actions = [
        { kind: 'labels', set: { type: 'feature', platform: 'cli', source: 'dogfooding' } },
        { kind: 'labels', set: { type: 'bug', platform: 'core' } },
      ];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    expect(fakeTicket(repo.dir, 'FAKE-2').labels.sort()).toEqual(
      ['cli', 'dogfooding', 'epic', 'feature', 'open-questions'].sort(),
    );
    expect(labelEvents(repo.dir, 'ticket:unlabelled').sort()).toEqual(['bug', 'core', 'groom']);
    const comment = lastComment(repo.dir);
    expect(comment).toContain('- applied: labels feature, cli, dogfooding');
    expect(comment).toContain('- reported, not marked: labels (the labels are already set)');
  });
}, 120_000);

test("groom holds back a labels action naming a label outside sail's groups, and reports why", async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    edit(sailDir, 'fake/tickets.json', '"labels": ["groom"]', '"labels": ["groom", "bug", "core"]');
    repo.git('commit', '-am', 'FAKE-2 carries labels');
    reseed(sailDir, 'decide', (output) => {
      output.actions = [{ kind: 'labels', set: { type: 'chore', platform: 'ios', source: 'dogfooding' } }];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    expect(fakeTicket(repo.dir, 'FAKE-2').labels.sort()).toEqual(['bug', 'core', 'open-questions']);
    expect(lastComment(repo.dir)).toContain(
      '- reported, not marked: labels (chore is not a type label; ios is not a platform label)',
    );
  });
}, 120_000);

test('groom rules a ticket manual: labels it manual, plans nothing, and still applies its relation', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    reseed(sailDir, 'decide', (output) => {
      output.actions = [
        { kind: 'manual', reason: 'needs a measurement, not a code change' },
        { kind: 'related', to: 'FAKE-1' },
      ];
      output.questions = [];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    const dir = onlyRun(repo.dir);
    const keys = readJournal(dir).entries.map((entry) => entry.key);
    expect(keys.slice(5)).toEqual([
      'jev-questions#1',
      'questions#1',
      'ticket-route#1',
      'decide#1',
      'jev-settled#1',
      'act#1',
    ]);
    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    expect(ticket.labels).toEqual(['manual']);
    expect(ticket.attachments).toEqual([]);
    expect(ticket.links.map((link) => link.title?.split(':')[0])).toEqual(['related FAKE-1']);
    const comment = lastComment(repo.dir);
    expect(comment).toContain('- applied: manual (needs a measurement, not a code change)');
    expect(comment).toContain('## Open questions\n\n- none\n\n## Actions');
    expect(comment).toContain('Labelled `manual`.');
    expect(labelEvents(repo.dir, 'ticket:labelled')).toEqual(['manual']);
    const act = readJournal(dir).entries.find((entry) => entry.key === 'act#1');
    expect(act?.output).toMatchObject({ labelled: ['manual'], attached: null });
  });
}, 120_000);

test('groom drops the open questions of a ticket it rules manual', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    reseed(sailDir, 'decide', (output) => {
      output.actions = [{ kind: 'manual', reason: 'a person walks through it' }];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    const comment = lastComment(repo.dir);
    expect(comment).toContain('## Open questions\n\n- none\n\n## Actions');
    expect(comment).not.toContain('(recommended)');
    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['manual']);
  });
}, 120_000);

test('groom takes factory off a ticket it rules manual', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    edit(sailDir, 'fake/tickets.json', '"labels": ["groom"]', '"labels": ["groom", "factory"]');
    repo.git('commit', '-am', 'FAKE-2 carries factory');
    reseed(sailDir, 'decide', (output) => {
      output.actions = [{ kind: 'manual', reason: 'belongs in another repository' }];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['manual']);
    expect(labelEvents(repo.dir, 'ticket:unlabelled').sort()).toEqual(['factory', 'groom']);
  });
}, 120_000);

test('groom takes manual off a ticket ruled manual before that it now plans', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    edit(sailDir, 'fake/tickets.json', '"labels": ["groom"]', '"labels": ["groom", "manual"]');
    repo.git('commit', '-am', 'FAKE-2 was ruled manual');
    reseed(sailDir, 'decide', (output) => {
      output.questions = [];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    expect(fakeTicket(repo.dir, 'FAKE-2').labels).toEqual(['planned', 'factory']);
    expect(labelEvents(repo.dir, 'ticket:unlabelled').sort()).toEqual(['groom', 'manual']);
  });
}, 120_000);

test('groom reports a manual beside a cancel that ends the ticket, and labels it groomed', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    reseed(sailDir, 'worth', (output) => {
      Object.assign(output, { verdict: 'cancel', confidence: 0.6 });
    });
    reseed(sailDir, 'decide', (output) => {
      output.actions = [
        { kind: 'manual', reason: 'no code change' },
        { kind: 'cancel', reason: 'already done' },
      ];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    const ticket = fakeTicket(repo.dir, 'FAKE-2');
    expect(ticket.state.type).toBe('canceled');
    expect(ticket.labels).toEqual(['groomed']);
    const comment = lastComment(repo.dir);
    expect(comment).toContain('- applied: cancel (already done)');
    expect(comment).toContain('- reported, not marked: manual (the ticket is already canceled)');
    expect(comment).not.toContain('- applied: manual');
  });
}, 120_000);

test('groom never cancels an epic', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    edit(sailDir, 'fake/tickets.json', '"labels": ["groom"]', '"labels": ["groom", "epic"]');
    repo.git('commit', '-am', 'FAKE-2 is an epic');
    reseed(sailDir, 'worth', (output) => {
      output.stale = true;
    });
    reseed(sailDir, 'decide', (output) => {
      output.actions = [{ kind: 'cancel', reason: 'stale' }];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    expect(fakeTicket(repo.dir, 'FAKE-2').state.type).toBe('unstarted');
    expect(lastComment(repo.dir)).toContain('- reported, not marked: cancel (started or an epic)');
  });
}, 120_000);

test("groom keeps bug-finder as a source label: a labels action naming it takes off the ticket's other source", async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    edit(sailDir, 'fake/tickets.json', '"labels": ["groom"]', '"labels": ["groom", "bug", "core", "dogfooding"]');
    repo.git('commit', '-am', 'FAKE-2 carries labels');
    reseed(sailDir, 'decide', (output) => {
      output.actions = [{ kind: 'labels', set: { type: 'bug', platform: 'core', source: 'bug-finder' } }];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    expect(fakeTicket(repo.dir, 'FAKE-2').labels.sort()).toEqual(['bug', 'bug-finder', 'core', 'open-questions']);
    expect(labelEvents(repo.dir, 'ticket:unlabelled').sort()).toEqual(['dogfooding', 'groom']);
  });
}, 120_000);

test('groom sets labels on a team that has no bug-finder label: it removes only the labels the ticket carries', async () => {
  await withTempRepo(async (repo) => {
    const sailDir = writeGroomRepo(repo);
    const team = ['groom', 'feature', 'bug', 'refactoring', 'core', 'cli', 'dashboard', 'dogfooding', 'code-review'];
    const more = ['field-report', 'epic', 'open-questions', 'groomed', 'manual', 'planned', 'factory', 'chore'];
    edit(
      sailDir,
      'fake/tickets.json',
      '{\n  "tickets": [',
      `{\n  "labels": ${JSON.stringify([...team, ...more])},\n  "tickets": [`,
    );
    edit(sailDir, 'fake/tickets.json', '"labels": ["groom"]', '"labels": ["groom", "bug", "core", "dogfooding"]');
    repo.git('commit', '-am', 'the team has no bug-finder label');
    reseed(sailDir, 'decide', (output) => {
      output.actions = [{ kind: 'labels', set: { type: 'feature', platform: 'cli', source: 'code-review' } }];
    });
    const { code, stderr } = await runCaptured(GROOM_RUN, repo.dir, { env: repo.env });
    expect({ code, stderr }).toEqual({ code: EXIT_OK, stderr: '' });

    expect(fakeTicket(repo.dir, 'FAKE-2').labels.sort()).toEqual(['cli', 'code-review', 'feature', 'open-questions']);
    expect(lastComment(repo.dir)).toContain('- applied: labels feature, cli, code-review');
  });
}, 120_000);
