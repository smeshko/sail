// The sail.*.v1 JSON Schemas and the checks against them: one document, a whole run directory, or a project.yaml.
// Ajv compiles a schema the first time it is used, so importing this module compiles nothing.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020, { type AnySchemaObject, type ErrorObject, type ValidateFunction } from 'ajv/dist/2020';
import comparison from '../../schemas/sail.comparison.v1.json' with { type: 'json' };
import event from '../../schemas/sail.event.v1.json' with { type: 'json' };
import journal from '../../schemas/sail.journal.v1.json' with { type: 'json' };
import project from '../../schemas/sail.project.v1.json' with { type: 'json' };
import registry from '../../schemas/sail.registry.v1.json' with { type: 'json' };
import result from '../../schemas/sail.result.v1.json' with { type: 'json' };
import run from '../../schemas/sail.run.v1.json' with { type: 'json' };
import summary from '../../schemas/sail.summary.v1.json' with { type: 'json' };
import { GRADE_LIST } from './model-grades';

export const SCHEMA_NAMES = [
  'sail.run.v1',
  'sail.journal.v1',
  'sail.event.v1',
  'sail.summary.v1',
  'sail.result.v1',
  'sail.project.v1',
  'sail.registry.v1',
  'sail.comparison.v1',
] as const;
export type SchemaName = (typeof SCHEMA_NAMES)[number];

const SCHEMAS: Record<SchemaName, AnySchemaObject> = {
  'sail.run.v1': run,
  'sail.journal.v1': journal,
  'sail.event.v1': event,
  'sail.summary.v1': summary,
  'sail.result.v1': result,
  'sail.project.v1': project,
  'sail.registry.v1': registry,
  'sail.comparison.v1': comparison,
};

/** One way a document breaks its schema. `path` is a JSON pointer into the document, `/` for the whole of it. */
export interface SchemaIssue {
  /** Relative to the run directory. */
  file?: string;
  /** 1-based, for an NDJSON line. */
  line?: number;
  schema?: SchemaName;
  path: string;
  message: string;
}

export interface RunDirReport {
  /** Documents checked per schema, whether or not they parsed. */
  counts: Partial<Record<SchemaName, number>>;
  issues: SchemaIssue[];
}

let ajv: Ajv2020 | undefined;
const validators = new Map<SchemaName, ValidateFunction>();

function validatorFor(schema: SchemaName): ValidateFunction {
  let validate = validators.get(schema);
  if (validate === undefined) {
    ajv ??= new Ajv2020({ strict: true, allErrors: true, allowUnionTypes: true });
    validate = ajv.compile(SCHEMAS[schema]);
    validators.set(schema, validate);
  }
  return validate;
}

function pointer(base: string, property: string): string {
  return `${base}/${property.replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

// Ajv reports a missing, unknown or badly named property at its parent object. Pointing at the property reads better.
function toIssue(error: ErrorObject): Pick<SchemaIssue, 'path' | 'message'> {
  if (error.propertyName !== undefined) {
    return { path: pointer(error.instancePath, error.propertyName), message: `name ${error.message}` };
  }
  switch (error.keyword) {
    case 'additionalProperties':
      return { path: pointer(error.instancePath, error.params.additionalProperty), message: 'is not allowed' };
    case 'unevaluatedProperties':
      return { path: pointer(error.instancePath, error.params.unevaluatedProperty), message: 'is not allowed' };
    case 'required':
      return { path: pointer(error.instancePath, error.params.missingProperty), message: 'is required' };
    case 'false schema':
      return { path: error.instancePath || '/', message: 'is not allowed' };
    default:
      return { path: error.instancePath || '/', message: error.message ?? 'is invalid' };
  }
}

const RESTATING = new Set(['if', 'propertyNames']);

// Rules JSON Schema can't state, checked once a document matches its schema. A multi-step call's outcome is its last
// step's, or `error` when the stage's end found a step's file gone, and JSON Schema can't compare against the last
// element of an array.
function ruleIssues(schema: SchemaName, data: unknown): SchemaIssue[] {
  if (schema !== 'sail.result.v1') return [];
  const result = data as { outcome: string; steps?: { outcome: string }[] };
  const last = result.steps?.at(-1);
  if (last === undefined || last.outcome === result.outcome || result.outcome === 'error') return [];
  return [{ schema, path: '/outcome', message: `must equal the last step's outcome (${last.outcome})` }];
}

/** Validates one parsed document against its schema and the rules beside it. An empty array means it is valid. */
export function validateDocument(schema: SchemaName, data: unknown): SchemaIssue[] {
  const validate = validatorFor(schema);
  if (validate(data)) return ruleIssues(schema, data);
  // `if` and `propertyNames` errors only restate the errors reported beneath them.
  return (validate.errors ?? [])
    .filter((error) => !RESTATING.has(error.keyword))
    .map((error) => ({ schema, ...toIssue(error) }));
}

type Doc = Record<string, unknown>;

interface Checked {
  data: Doc;
  valid: boolean;
}

/** Parses and validates one document. Returns it unless it didn't parse. */
function checkText(
  report: RunDirReport,
  schema: SchemaName,
  file: string,
  text: string,
  line?: number,
): Checked | undefined {
  report.counts[schema] = (report.counts[schema] ?? 0) + 1;
  const at: Pick<SchemaIssue, 'file' | 'line' | 'schema'> =
    line === undefined ? { file, schema } : { file, line, schema };
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    report.issues.push({ ...at, path: '/', message: `is not valid JSON: ${(error as Error).message}` });
    return undefined;
  }
  const issues = validateDocument(schema, data);
  for (const issue of issues) report.issues.push({ ...issue, ...at });
  return { data: data as Doc, valid: issues.length === 0 };
}

// A journal line and a multi-step call each point at result.json files by run-relative path. Both are written after
// the result they point at, so the result must exist and agree on every field the link names. `view` shapes the
// result the way the linking document records it.
function checkLink(
  report: RunDirReport,
  at: SchemaIssue,
  results: ReadonlyMap<string, Checked>,
  target: string,
  expected: Doc,
  view: (result: Doc) => Doc = (result) => result,
): void {
  const linked = results.get(target);
  if (linked === undefined) {
    report.issues.push({ ...at, message: `points at no result.json: ${target}` });
    return;
  }
  if (!linked.valid) return; // its own issues are reported
  const actual = view(linked.data);
  const differ = Object.entries(expected)
    .filter(([field, value]) => value !== undefined && !Bun.deepEquals(actual[field], value))
    .map(([field, value]) =>
      typeof value === 'object' && value !== null
        ? field
        : `${field} (${JSON.stringify(actual[field])}, not ${JSON.stringify(value)})`,
    );
  if (differ.length > 0)
    report.issues.push({ ...at, message: `points at ${target}, which differs in ${differ.join(', ')}` });
}

// The journal records a result's files as name → run-relative path.
const asJournaled = (result: Doc): Doc => ({
  ...result,
  files: Object.fromEntries(
    Object.entries(result.files as Record<string, { path: string }>).map(([name, entry]) => [name, entry.path]),
  ),
});

// Call directories are `NN-<stage>/call-N/`, with a multi-step call's steps below them. Nothing else in a run
// directory is walked: the workspace in particular is the repository's checkout and may hold any result.json.
// Only the engine's own records count: a file a step produced under an `out/` is no result, whatever its name.
const RESULT_FILES = new Bun.Glob('[0-9][0-9]*-*/**/result.json');
const ENGINE_RESULT = /^\d{2,}-[^/]+\/call-\d+(\/try-\d+)?(\/steps\/\d+-[^/]+(\/try-\d+)?)?\/result\.json$/;

/**
 * Validates run.json, every journal and event line, summary.json and every call's result.json in `dir`. Checks that
 * the journal's and the events file's `seq` values run 1, 2, 3… without a gap, and that every journal line and
 * multi-step call points at a result that agrees with it: the run's own, but for a seeded run's reused calls.
 */
export function validateRunDir(dir: string): RunDirReport {
  const report: RunDirReport = { counts: {}, issues: [] };
  const read = (file: string): string | undefined =>
    existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8') : undefined;

  const headerText = read('run.json');
  if (headerText === undefined)
    report.issues.push({ file: 'run.json', schema: 'sail.run.v1', path: '/', message: 'is missing' });
  const header = headerText === undefined ? undefined : checkText(report, 'sail.run.v1', 'run.json', headerText);
  const runId = header?.valid ? header.data.runId : undefined;

  const journal: { line: number; data: Doc }[] = [];
  const events: { line: number; data: Doc }[] = [];
  const journaled = new Set<unknown>(); // every parsed line's resultPath, valid or not
  for (const [file, schema, place] of [
    ['journal.ndjson', 'sail.journal.v1', 'the journal'],
    ['events.ndjson', 'sail.event.v1', 'the events file'],
  ] as const) {
    const lines = read(file)?.split('\n') ?? [];
    let position = 0;
    lines.forEach((text, i) => {
      if (text.trim() === '') return;
      position++;
      const checked = checkText(report, schema, file, text, i + 1);
      if (checked === undefined) return;
      if (schema === 'sail.journal.v1') journaled.add(checked.data.resultPath);
      if (!checked.valid) return;
      (schema === 'sail.journal.v1' ? journal : events).push({ line: i + 1, data: checked.data });
      if (checked.data.seq !== position) {
        report.issues.push({
          file,
          line: i + 1,
          schema,
          path: '/seq',
          message: `must be ${position}, its place in ${place}`,
        });
      }
    });
  }

  const summaryText = read('summary.json');
  const summary =
    summaryText === undefined ? undefined : checkText(report, 'sail.summary.v1', 'summary.json', summaryText);

  const results = new Map<string, Checked>();
  for (const file of [...RESULT_FILES.scanSync({ cwd: dir })].filter((path) => ENGINE_RESULT.test(path)).sort()) {
    const checked = checkText(report, 'sail.result.v1', file, readFileSync(join(dir, file), 'utf8'));
    if (checked) results.set(file, checked);
  }

  const reused = reusedLines(report, header?.valid === true ? header.data.fromRun : undefined, events);
  for (const { line, data } of journal) {
    const at: SchemaIssue = {
      file: 'journal.ndjson',
      line,
      schema: 'sail.journal.v1',
      path: '/resultPath',
      message: '',
    };
    const { key, stage, call, step, outcome, output, files } = data;
    const expected = {
      runId: reused.has(data.seq) ? undefined : runId,
      key,
      stage,
      call,
      step,
      outcome,
      output,
      files,
    };
    checkLink(report, at, results, String(data.resultPath), expected, asJournaled);
  }
  for (const [file, { data, valid }] of results) {
    if (!valid || !Array.isArray(data.steps)) continue;
    (data.steps as Doc[]).forEach((step, i) => {
      const at: SchemaIssue = { file, schema: 'sail.result.v1', path: `/steps/${i}/resultPath`, message: '' };
      const expected = { runId: data.runId, key: `${data.key}/${step.step}`, stage: data.stage, call: data.call };
      checkLink(report, at, results, String(step.resultPath), {
        ...expected,
        step: step.step,
        kind: step.kind,
        outcome: step.outcome,
      });
    });
  }

  // A result with no journal line is either the crash window a resume re-runs (the engine writes result.json, then
  // appends the journal) or an interrupted try. Either way, once a later try of that call is journaled, the earlier
  // try is superseded. A completed run has left its replay loop, so by then every other result it holds is journaled.
  if (summary?.valid && summary.data.status === 'completed') {
    if ((report.counts['sail.journal.v1'] ?? 0) === 0) {
      report.issues.push({
        file: 'journal.ndjson',
        schema: 'sail.journal.v1',
        path: '/',
        message: 'is missing or empty, and the run completed',
      });
    } else {
      const journaledCalls = new Set([...journaled].map((path) => callOf(String(path))));
      for (const file of results.keys()) {
        if (!journaled.has(file) && !journaledCalls.has(callOf(file)))
          report.issues.push({
            file,
            schema: 'sail.result.v1',
            path: '/',
            message: 'is not journaled, and the run completed',
          });
      }
    }
  }
  return report;
}

/**
 * The journal lines of a seeded run's reused calls, whose results name the run each one ran in: the lines its events
 * report with a `journal:append` carrying `fromRun`, as the run opened. Each must name the header's `fromRun`, and
 * together they must be the journal's first lines. Every other line's result names this run.
 */
function reusedLines(report: RunDirReport, fromRun: unknown, events: { line: number; data: Doc }[]): Set<unknown> {
  const reported = events.filter(({ data }) => data.type === 'journal:append' && data.fromRun !== undefined);
  for (const { line, data } of reported) {
    if (data.fromRun === fromRun) continue;
    const header = fromRun === undefined ? 'run.json names no fromRun' : `run.json's fromRun is ${fromRun}`;
    report.issues.push({
      file: 'events.ndjson',
      line,
      schema: 'sail.event.v1',
      path: '/fromRun',
      message: `reports a reused call from run ${data.fromRun}, but ${header}`,
    });
  }
  const lines = new Set(reported.map(({ data }) => data.line));
  for (const { line, data } of reported) {
    if (Number(data.line) <= lines.size) continue;
    report.issues.push({
      file: 'events.ndjson',
      line,
      schema: 'sail.event.v1',
      path: '/line',
      message: `reports journal line ${data.line} as a reused call after a call of the run: reused calls are the journal's first lines`,
    });
  }
  return lines;
}

/** `NN-<stage>/call-N`: the first two segments of a run-relative result path, the call every try of it belongs to. */
function callOf(resultPath: string): string {
  return resultPath.split('/').slice(0, 2).join('/');
}

/** Reads and validates a `.sail/project.yaml`. A file that can't be read or parsed is one issue at `/`. */
export function validateProjectFile(path: string): SchemaIssue[] {
  let data: unknown;
  try {
    data = Bun.YAML.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    return [{ schema: 'sail.project.v1', path: '/', message: (error as Error).message }];
  }
  return validateDocument('sail.project.v1', data).map((issue) =>
    /^\/models\/[^/]+\/rank$/.test(issue.path) ? { ...issue, message: `must be a grade: ${GRADE_LIST}` } : issue,
  );
}

/** `file[:line]  [schema]  path message`, leaving out what the issue doesn't carry. */
export function formatIssue(issue: SchemaIssue): string {
  const where = issue.file === undefined ? '' : `${issue.file}${issue.line === undefined ? '' : `:${issue.line}`}  `;
  const schema = issue.schema === undefined ? '' : `[${issue.schema}]  `;
  return `${where}${schema}${issue.path} ${issue.message}`;
}
