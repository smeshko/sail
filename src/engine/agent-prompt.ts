// prepareAgentPrompt(): an agent step's prompt, in the parts its harness receives. The message is the step's
// `prompt.md` and the shared fragments, rendered with the call's bindings, then a corrective try's feedback. The
// repository's convention files are apart from it, so two steps with the same conventions hand their harness the same
// text, which goes in the session's system prompt and is read from the prompt cache. `text` is the record `prompt.md`
// keeps: the conventions, then the message. Neither the conventions nor the feedback is read as a template, and the
// feedback goes inside an untrusted-input block.
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import type { SystemMode } from '../sdk/steps';
import { inputVar, type PreparedBindings } from './bindings';
import { changedPaths, type MemoryEntry, matchEntries, readMemory } from './memory';
import { type FragmentName, renderPrompt } from './prompt';
import { type RenderValues, render, wrapUntrusted } from './render';
import { markUntrusted } from './untrusted';

/** The convention files a prompt starts with when `project.yaml` names none, in order. One that doesn't exist is skipped. */
export const DEFAULT_CONVENTIONS = ['AGENTS.md', 'CLAUDE.md'] as const;

/** The `source` of the untrusted-input block that holds a corrective try's problems. */
export const FEEDBACK_SOURCE = 'the problems found in your last output';

/** The heading of the step's own prompt in the record `prompt.md` keeps, there only when a convention precedes it. */
export const TASK_HEADING = '## Your task';

export interface AgentPromptOptions {
  /** The repository's `.sail/`. The workspace is the directory that holds it. */
  sailDir: string;
  /** The prompt's absolute path. */
  file: string;
  bindings: PreparedBindings;
  /** The `INPUT_<NAME>` variables: where this try's `$STAGE_IN` holds each binding. */
  inputs: Readonly<Record<string, string>>;
  /** `project.yaml`'s `conventions`, each relative to the workspace. Left out, the defaults are used. */
  conventions?: readonly string[];
  /** The step's system file: `file` absolute, `mode` as the step declares it, `append` by default. */
  system?: { file: string; mode: SystemMode };
  /** The step's memory name: the entries of `.sail/memory/<name>.yaml` that match the call join the prompt. */
  memory?: string;
  /** With `memory`: the absolute path of the step's memory prompt, whose rendered rules end the message, with the ids the memory holds. */
  memoryRules?: string;
  /** The messages of the validation failure this try corrects, appended last inside one untrusted-input block. */
  feedback?: readonly string[];
}

/** One piece of the record `prompt.md` keeps: its kind, its name, its size in UTF-8 bytes as written and its untrusted values. */
export type PromptPart = {
  kind: 'convention' | 'system' | 'task' | 'fragment' | 'memory' | 'memory-rules' | 'feedback';
  name: string;
  bytes: number;
  untrusted: number;
};

const bytesOf = (text: string) => Buffer.byteLength(text);

export type AgentPrompt =
  | {
      ok: true;
      /** The record `prompt.md` keeps: the conventions, `## Your task` and the message. */
      text: string;
      /** What the session is sent: the step's prompt, then a corrective try's feedback. */
      message: string;
      /** The convention files' text, for the harness's system prompt; absent when the step has none. */
      conventionsText?: string;
      /** The untrusted values the prompt prints. */
      untrusted: number;
      fragments: { name: FragmentName; origin: string }[];
      /** The size of `text` in UTF-8 bytes. */
      bytes: number;
      /** The pieces of `text` in record order, each with its bytes and the untrusted values it prints. */
      parts: PromptPart[];
      /** The convention files the prompt starts with, each relative to the workspace, in order. */
      conventions: string[];
      /** The step's system file, read: its path relative to the workspace, its mode and its text. */
      system?: { path: string; mode: SystemMode; text: string };
      /** The step's memory, when it names one: its name, its file relative to the workspace and the ids loaded. */
      memory?: { name: string; path: string; loaded: string[] };
      /** The memory rules, when the step names them: whether they could be read and rendered, and why not. */
      memoryRules?: { ok: true } | { ok: false; message: string };
    }
  /** Why there is no prompt: a file that can't be read, a template that can't be rendered. */
  | { ok: false; message: string };

/**
 * The record of a prompt: `message` alone, or what the session is told before it, in the order it is told it, then
 * `## Your task` and `message`. A system file in `replace` mode comes first, the conventions next, and one in `append`
 * mode after them.
 */
export const promptRecord = (
  conventionsText: string | undefined,
  message: string,
  system?: { text: string; mode: SystemMode },
): string => {
  const section = `## System file (${system?.mode})\n\n${system?.text.trimEnd()}`;
  const before = [
    ...(system?.mode === 'replace' ? [section] : []),
    ...(conventionsText === undefined ? [] : [conventionsText]),
    ...(system?.mode === 'append' ? [section] : []),
  ];
  return before.length === 0 ? message : `${before.join('\n\n')}\n\n${TASK_HEADING}\n\n${message}`;
};

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/**
 * The values a prompt or a document's template is rendered with, by binding name: a value as its schema parsed it,
 * with the strings the schema marks untrusted marked so; a file as where `$STAGE_IN` holds its copy; and null for a
 * binding left unbound, so `#if` can read it.
 */
export function bindingValues(bindings: PreparedBindings, inputs: Readonly<Record<string, string>>): RenderValues {
  const values: [string, unknown][] = [];
  for (const [key, binding] of Object.entries(bindings.consumes)) {
    if (binding.kind === 'value' && Object.hasOwn(bindings.values, key)) {
      values.push([key, markUntrusted(binding.schema, bindings.values[key], key)]);
    } else {
      values.push([key, binding.kind === 'file' ? (inputs[inputVar(key)] ?? null) : null]);
    }
  }
  return Object.fromEntries(values);
}

/** Whether `path` is `root` or below it. */
export function isWithin(root: string, path: string): boolean {
  const inside = relative(root, path);
  return inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside);
}

/**
 * Reads the convention files: the listed ones, each of which must be a regular file inside the workspace, or the
 * defaults that exist when none is listed. A file two names lead to, as a `CLAUDE.md` linked to `AGENTS.md` does, is
 * read once, under the first.
 */
function readConventions(
  workspace: string,
  listed: readonly string[] | undefined,
): { files: { path: string; text: string }[] } | { message: string } {
  const files: { path: string; text: string }[] = [];
  /** The real path of each file read. */
  const read = new Set<string>();
  for (const name of listed ?? DEFAULT_CONVENTIONS) {
    const refused = (why: string) => ({ message: `convention ${name} ${why}` });
    if (isAbsolute(name)) return refused('is absolute: a convention is a path inside the repository');
    const path = resolve(workspace, name);
    try {
      const stat = statSync(path, { throwIfNoEntry: false });
      if (stat === undefined || !stat.isFile()) {
        if (listed === undefined) continue;
        return refused(stat === undefined ? "doesn't exist" : 'is not a regular file');
      }
      // A symlink on the way can lead out of the repository, which the path alone doesn't show.
      const real = realpathSync(path);
      if (!isWithin(realpathSync(workspace), real)) return refused('is outside the repository');
      if (read.has(real)) continue;
      read.add(real);
      files.push({ path: name, text: readFileSync(real, 'utf8') });
    } catch (error) {
      return refused(`can't be read: ${messageOf(error)}`);
    }
  }
  return { files };
}

/**
 * Reads the system file: a regular file whose real path is inside `sailDir`, with some text in it. `path` is relative to
 * the workspace, the directory that holds `.sail/`, as a convention's is.
 */
function readSystem(
  sailDir: string,
  { file, mode }: { file: string; mode: SystemMode },
): { path: string; mode: SystemMode; text: string } | { message: string } {
  const path = relative(dirname(sailDir), file).split(sep).join('/');
  const refused = (why: string) => ({ message: `system file ${path} ${why}` });
  try {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (stat === undefined || !stat.isFile()) {
      return refused(stat === undefined ? "doesn't exist" : 'is not a regular file');
    }
    const real = realpathSync(file);
    if (!isWithin(realpathSync(sailDir), real)) return refused('is outside .sail/');
    const text = readFileSync(real, 'utf8');
    if (text.trim() === '') return refused('is empty');
    return { path, mode, text };
  } catch (error) {
    return refused(`can't be read: ${messageOf(error)}`);
  }
}

/**
 * Loads the entries of the step's memory that match the call: a path glob against the files the patches it consumes
 * change (a planned binding named `*.patch`), a keyword against the text of every planned binding.
 */
function loadMemory(
  sailDir: string,
  name: string,
  bindings: PreparedBindings,
): { name: string; path: string; loaded: string[]; section?: string; entries: MemoryEntry[] } | { message: string } {
  const read = readMemory(sailDir, name);
  if ('message' in read) return read;
  const paths: string[] = [];
  const texts: string[] = [];
  for (const { name: planned, write } of bindings.planned) {
    let text: string;
    try {
      text = 'text' in write ? write.text : readFileSync(write.copy, 'utf8');
    } catch (error) {
      return { message: `memory file ${read.path} can't be matched: ${planned} can't be read: ${messageOf(error)}` };
    }
    texts.push(text);
    if (planned.endsWith('.patch')) paths.push(...changedPaths(text));
  }
  const entries = matchEntries(read.entries, { paths, texts });
  const record = { name, path: read.path, loaded: entries.map(({ id }) => id), entries: read.entries };
  if (entries.length === 0) return record;
  const lines = entries.map(({ id, source, memory }) => `- **${id}** (source: ${source}): ${memory}`);
  return {
    ...record,
    section: `## Memory\n\nWhat earlier runs and rulings settled, from ${read.path}:\n\n${lines.join('\n')}`,
  };
}

export function prepareAgentPrompt(options: AgentPromptOptions): AgentPrompt {
  const { sailDir, file, bindings, inputs, feedback = [] } = options;
  const conventions = readConventions(dirname(sailDir), options.conventions);
  if ('message' in conventions) return { ok: false, message: conventions.message };
  const system = options.system === undefined ? undefined : readSystem(sailDir, options.system);
  if (system !== undefined && 'message' in system) return { ok: false, message: system.message };
  const memory = options.memory === undefined ? undefined : loadMemory(sailDir, options.memory, bindings);
  if (memory !== undefined && 'message' in memory) return { ok: false, message: memory.message };
  let rendered: ReturnType<typeof renderPrompt>;
  try {
    rendered = renderPrompt({ sailDir, file, values: bindingValues(bindings, inputs) });
  } catch (error) {
    return { ok: false, message: messageOf(error) };
  }
  let untrusted = rendered.untrusted;
  let rules: { ok: true } | { ok: false; message: string } | undefined;
  const values = bindingValues(bindings, inputs);
  const sections = conventions.files.map(({ path, text }) => `## Repository conventions: ${path}\n\n${text.trimEnd()}`);
  const parts = [rendered.text.trimEnd()];
  const memoryParts: PromptPart[] = [];
  if (memory?.section !== undefined) {
    parts.push(memory.section);
    memoryParts.push({ kind: 'memory', name: 'memory', bytes: bytesOf(memory.section), untrusted: 0 });
  }
  if (memory !== undefined && options.memoryRules !== undefined) {
    try {
      const template = readFileSync(options.memoryRules, 'utf8');
      const done = render(template, values);
      const ids = memory.entries.map(({ id }) => id);
      const held =
        ids.length === 0 ? 'The memory holds no entries yet.' : `The memory already holds: ${ids.join(', ')}.`;
      const section = `## Memory proposal\n\n${done.text.trimEnd()}\n\n${held}`;
      parts.push(section);
      memoryParts.push({
        kind: 'memory-rules',
        name: 'memory proposal',
        bytes: bytesOf(section),
        untrusted: done.untrusted,
      });
      untrusted += done.untrusted;
      rules = { ok: true };
    } catch (error) {
      rules = { ok: false, message: messageOf(error) };
    }
  }
  if (feedback.length > 0) {
    const intro = 'Your last output was rejected. Fix each problem below, then submit again.';
    const problems = wrapUntrusted(feedback.map((message) => message.trimEnd()).join('\n\n'), FEEDBACK_SOURCE);
    const section = `## Fix your last output\n\n${intro}\n\n${problems}`;
    parts.push(section);
    memoryParts.push({ kind: 'feedback', name: 'feedback', bytes: bytesOf(section), untrusted: 1 });
  }
  const message = `${parts.join('\n\n')}\n`;
  const conventionsText = sections.length > 0 ? sections.join('\n\n') : undefined;
  const text = promptRecord(conventionsText, message, system);
  const systemPart: PromptPart[] =
    system === undefined
      ? []
      : [
          {
            kind: 'system',
            name: system.path,
            bytes: bytesOf(`## System file (${system.mode})\n\n${system.text.trimEnd()}`),
            untrusted: 0,
          },
        ];
  const conventionParts: PromptPart[] = sections.map((section, at) => ({
    kind: 'convention',
    name: conventions.files[at]?.path ?? '',
    bytes: bytesOf(section),
    untrusted: 0,
  }));
  const pieces: PromptPart[] = [
    ...(system?.mode === 'replace' ? systemPart : []),
    ...conventionParts,
    ...(system?.mode === 'append' ? systemPart : []),
    ...rendered.parts.map(({ kind, name, text: piece, untrusted: count }) => ({
      kind,
      name,
      bytes: bytesOf(piece),
      untrusted: count,
    })),
    ...memoryParts,
  ];
  return {
    ok: true,
    text,
    bytes: bytesOf(text),
    parts: pieces,
    message,
    ...(conventionsText === undefined ? {} : { conventionsText }),
    untrusted: untrusted + (feedback.length > 0 ? 1 : 0),
    fragments: rendered.fragments,
    conventions: conventions.files.map(({ path }) => path),
    ...(system === undefined ? {} : { system }),
    ...(memory === undefined ? {} : { memory: { name: memory.name, path: memory.path, loaded: memory.loaded } }),
    ...(rules === undefined ? {} : { memoryRules: rules }),
  };
}
