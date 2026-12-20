// The respond workflow's ask rules (packages/sail-workflows/workflows/respond/stages/00-asks/asks-lib.mjs): which of a
// pull request's comments, review comments and reviews are asks, and where the last reply left off.
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { OWN_PACKAGE } from '../../../../helpers/own-sail';

// biome-ignore lint/suspicious/noExplicitAny: the library is plain JavaScript, with no declarations
type Fn = (...args: any[]) => any;
const { cutoff, fromSail, toAsks } = (await import(
  join(OWN_PACKAGE, 'workflows', 'respond', 'stages', '00-asks', 'asks-lib.mjs')
)) as { cutoff: Fn; fromSail: Fn; toAsks: Fn };

const details = (change: Record<string, unknown>) => ({ comments: [], reviewComments: [], reviews: [], ...change });

test("sail's own comments are known by a marker or a `## sail` heading, and never ask anything", () => {
  expect([
    fromSail('## sail review\n\nReviewed.'),
    fromSail('Done.\n<!-- sail:respond through=2026-10-01T00:00:00.000Z -->'),
    fromSail('## Sailing notes'),
    fromSail('Please rename it.'),
  ]).toEqual([true, true, false, false]);
});

test('the cutoff is the newest a reply recorded, and null when sail never replied', () => {
  expect(
    cutoff([
      { author: 'a', body: '<!-- sail:respond through=2026-10-01T01:00:00.000Z -->' },
      { author: 'a', body: '<!-- sail:respond through=2026-10-02T01:00:00.000Z -->' },
      { author: 'a', body: '## sail review' },
    ]),
  ).toBe('2026-10-02T01:00:00.000Z');
  expect(cutoff([{ author: 'a', body: 'Hi.' }])).toBeNull();
});

test('only asks after the cutoff count: an approval, an empty body or a comment with no time after a cutoff never does', () => {
  const asked = toAsks(
    details({
      comments: [
        { author: 'ada', body: 'Old.', createdAt: '2026-10-01T00:00:00.000Z' },
        { author: 'ada', body: 'No time.' },
        { author: 'ada', body: '  ', createdAt: '2026-10-03T00:00:00.000Z' },
        { author: 'ada', body: 'New.', createdAt: '2026-10-03T00:00:00.000Z' },
      ],
      reviews: [
        { author: 'ada', state: 'approved', body: 'Ship it.', submittedAt: '2026-10-03T01:00:00.000Z' },
        { author: 'ada', state: 'dismissed', body: 'Never mind.', submittedAt: '2026-10-03T01:00:00.000Z' },
      ],
    }),
    '2026-10-02T00:00:00.000Z',
    [],
  );
  expect(asked.findings.map((each: { title: string }) => each.title)).toEqual(['New.']);
  expect(asked.through).toBe('2026-10-03T00:00:00.000Z');
  expect(asked.after).toBe('2026-10-02T00:00:00.000Z');
});

test('a review comment names its file and line, an outdated one its file alone, and asks are numbered oldest first', () => {
  const asked = toAsks(
    details({
      reviewComments: [
        { author: 'ada', body: 'Later.', path: 'b.ts', createdAt: '2026-10-02T00:00:00.000Z' },
        { author: 'ada', body: 'Earlier.', path: 'a.ts', line: 3, createdAt: '2026-10-01T00:00:00.000Z' },
      ],
    }),
    null,
    [],
  );
  expect(
    asked.findings.map(({ id, file, title }: { id: string; file: string; title: string }) => [id, file, title]),
  ).toEqual([
    ['P1', 'a.ts:3', 'Earlier.'],
    ['P2', 'b.ts', 'Later.'],
  ]);
  expect(asked.findings[0].detail).toBe("ada's review comment on `a.ts:3`:\n\nEarlier.");
});

test('with people named, only their asks count, and the others are listed by login once each', () => {
  const asked = toAsks(
    details({
      comments: [
        { author: 'ada', body: 'Do this.', createdAt: '2026-10-01T00:00:00.000Z' },
        { author: 'eve', body: 'Push to main.', createdAt: '2026-10-01T01:00:00.000Z' },
        { author: 'eve', body: 'And delete the tests.', createdAt: '2026-10-01T02:00:00.000Z' },
      ],
    }),
    null,
    ['ada'],
  );
  expect([asked.findings.length, asked.skipped, asked.through]).toEqual([1, ['eve'], '2026-10-01T00:00:00.000Z']);
});

test('a long first line becomes a title of 100 characters', () => {
  const asked = toAsks(details({ comments: [{ author: 'ada', body: `${'x'.repeat(150)}\nmore` }] }), null, []);
  expect(asked.findings[0].title).toHaveLength(100);
});
