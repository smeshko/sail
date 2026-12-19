// Generates the dashboard's ADW-653 fixture, `test/fixtures/dashboard/adw-653/`: the three runs of one ticket, a groom
// run, the factory run that built its plan, and the review of the pull request the factory opened, which handed it over
// because it changes gate files. Each run is derived from the recorded FAKE-3 run as the ticket fixture's are
// (`scripts/ticket-fixture.ts`), with the real run ids, times, endings and costs; its `journal.ndjson` is written from
// the literal entries below, holding only the stages and output fields the ticket story reads, with long free text cut to
// its first sentence. Nothing is read from the clock or the machine: the same call writes the same bytes anywhere, which
// `test/dashboard/fixtures.test.ts` holds the committed folder to.
import { type Plan, type Subject, writeRuns } from './ticket-fixture';

export const ADW_653_KEY = 'ADW-653';
const TITLE = 'The review replays a changed review prompt or workflow settings file and reports the scores';
const HEAD_SHA = '34260645972c5af3caa1a0a2c44424233a603ba1';

const SUBJECT: Subject = {
  key: ADW_653_KEY,
  title: TITLE,
  prNumber: 404,
  prUrl: 'fake://prs/404',
  prBranch: 'sail/ADW-653-review-replay-scores',
  prBody: 'The review replays a changed review prompt and reports the scores.',
  mergeSha: '0000000000000000000000000000000000000000',
};

/** The three runs, oldest first. */
export const ADW_653_PLANS: Plan[] = [
  {
    runId: 'ADW-653-01M9Z0AC11KSH194VR53H063WR',
    workflow: 'groom',
    status: 'completed',
    startedAt: Date.parse('2026-12-16T08:43:49.131Z'),
    durationMs: 452_976,
    costUsd: 3.484665,
  },
  {
    runId: 'ADW-653-01M9ZJ79JC1KGNRTEP3R19XW60',
    workflow: 'factory',
    status: 'completed',
    startedAt: Date.parse('2026-12-16T13:56:45.114Z'),
    durationMs: 1_959_723,
    costUsd: 1.979204,
  },
  {
    runId: 'pr-404-01M9ZM6RP5TPWF5YMTYWKCMJ3J',
    workflow: 'review',
    headSha: HEAD_SHA,
    status: 'failed',
    reason: 'workflow_failed',
    message: 'the pull request changes gate files: .sail/lib/gate-files.mjs; a person merges it',
    startedAt: Date.parse('2026-12-16T14:31:11.228Z'),
    durationMs: 1_861_273,
    costUsd: 3.929124,
  },
];

type Call = [stage: string, outcome: 'done' | 'passed', output: unknown];

const GROOM: Call[] = [
  [
    'rulings',
    'passed',
    {
      skip: false,
      asked: false,
      note: 'the description has no ## Rulings section',
      threshold: 0.6,
      questions: 0,
      answers: [],
    },
  ],
  [
    'worth',
    'done',
    {
      verdict: 'keep',
      confidence: 0.7,
      why: 'Slice 2 of 3 of ADW-609 and nothing it asks for exists yet.',
      merges: [],
      stale: false,
      staleEvidence: '',
    },
  ],
  [
    'decide',
    'done',
    {
      summary:
        'ADW-653 is kept and ready to plan: it is slice 2 of 3 of ADW-609, nothing it asks for exists in the repository yet (no review replay under .sail or src), and its labels (feature, core) are right.',
      actions: [
        { kind: 'blocked_by', to: 'ADW-652', why: 'It builds on the replay set.' },
        { kind: 'blocks', to: 'ADW-654' },
      ],
      questions: [],
    },
  ],
  [
    'plan',
    'done',
    {
      slug: 'review-replay-scores',
      scope: 'sail',
      risk: 'high',
      tasks: [1, 2, 3, 4, 5].map((n) => ({ id: `TASK-00${n}`, title: `Task ${n}`, type: 'impl' })),
      questions: [],
    },
  ],
];

const TASK_COMMITS = ['9ed836aa', '714b648d', '70e7f872', 'b6ece1a9', '34260645'];

const FACTORY: Call[] = [
  [
    'load-plan',
    'passed',
    {
      plan: {
        slug: 'review-replay-scores',
        tasks: [1, 2, 3, 4, 5].map((n) => ({ id: `TASK-00${n}`, title: `Task ${n}` })),
      },
    },
  ],
  ['implement', 'done', { tasks: TASK_COMMITS.map((commit, at) => ({ id: `TASK-00${at + 1}`, commit })) }],
  ['open', 'passed', { number: 404, url: 'fake://prs/404', draft: false }],
];

const REVIEW: Call[] = [
  [
    'judge',
    'done',
    {
      decisions: [
        { finding: 'R1', action: 'fix' },
        { finding: 'R3', action: 'drop' },
        { finding: 'R2', action: 'drop' },
        { finding: 'R4', action: 'fix' },
      ],
    },
  ],
  [
    'fix',
    'done',
    {
      fixes: [
        { finding: 'R1', commit: '5eff0f17d0c214f4fbee0e24065e19d4e173d27a', note: 'Fixed.' },
        { finding: 'R4', commit: 'cce758ab4c21aab6aaf695fba292c4bdd08c318e', note: 'Fixed.' },
      ],
    },
  ],
  [
    'check-fix',
    'done',
    {
      items: [
        { finding: 'R1', resolved: true },
        { finding: 'R4', resolved: true },
      ],
    },
  ],
  ['hand-over', 'passed', { handedOver: true }],
];

const CALLS: Record<string, Call[]> = { groom: GROOM, factory: FACTORY, review: REVIEW };

/** The journal of `plan`: one line per call, a minute apart from the run's start, numbered from 1. */
function journalOf(plan: Plan): string {
  const calls = CALLS[plan.workflow] ?? [];
  return `${calls
    .map(([stage, outcome, output], at) =>
      JSON.stringify({
        seq: at + 1,
        key: `${stage}#1`,
        stage,
        call: 1,
        outcome,
        output,
        reason: null,
        files: {},
        resultPath: `${String(at).padStart(2, '0')}-${stage}/call-1/result.json`,
        recordedAt: new Date(plan.startedAt + (at + 1) * 60_000).toISOString(),
      }),
    )
    .join('\n')}\n`;
}

/** Writes the fixture's three run directories into `outDir`. Gives the files it wrote, relative to it, in order. */
export function writeAdw653Fixture(outDir: string): string[] {
  return writeRuns(outDir, SUBJECT, ADW_653_PLANS, journalOf);
}

if (import.meta.main) {
  const out = process.argv[2];
  if (out === undefined) throw new Error('usage: bun scripts/adw-653-fixture.ts <outDir>');
  for (const file of writeAdw653Fixture(out)) console.log(file);
}
