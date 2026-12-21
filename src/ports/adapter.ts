// What makes an adapter, and what the core knows of each port without calling it: an adapter definition (DECISIONS D2),
// each port's operations and its capabilities schema (D9). The adapter registry checks an adapter it didn't write
// against these tables.
import type { z } from 'zod';
import type { Port } from '../engine/config';
import type { CodeHost } from './code-host';
import type { Harness } from './harness';
import type { Jev } from './jev';
import type { ProviderOptions, TicketSource } from './ticket-source';
import {
  CodeHostCapabilities,
  HarnessCapabilities,
  JevCapabilities,
  TicketSourceCapabilities,
  WorkspaceCapabilities,
} from './types';
import type { WorkspacePort } from './workspace';

export type Env = Readonly<Record<string, string | undefined>>;

/** An adapter's `project.yaml` entry without `use`. */
export type AdapterOptions = Readonly<Record<string, unknown>>;

/** What `create` receives beside the adapter's options. */
export interface AdapterContext extends ProviderOptions {
  /** The repository: the directory that holds `.sail/`. */
  readonly root: string;
  readonly sailDir: string;
  readonly runsDir: string;
  readonly env: Env;
  /**
   * Reads the credential variable `name` again from its source, uncached: its new value, or undefined when the source
   * holds none or the environment set it rather than a source. For a token that expires while the adapter lives on, as
   * `gh auth token`'s do under a watcher.
   */
  readonly refreshCredential?: (name: string) => Promise<string | undefined>;
}

/** A model a harness can't run, and why. */
export interface ModelProblem {
  readonly model: string;
  readonly problem: string;
  /** A login or a credential variable would fix it; left out, the model can't run as configured. */
  readonly missing?: 'credential';
}

export interface AdapterDefinition<A> {
  /**
   * The environment variables this adapter needs, given its options, the environment and, for a harness, the model ids
   * the config's aliases route to it (none, or left out, for another port). An entry that is a list is met by any one of its
   * variables.
   */
  requires?(options: AdapterOptions, env: Env, models?: readonly string[]): readonly (string | readonly string[])[];
  versions?(): Readonly<Record<string, string>>;
  /**
   * For a harness: why it can't run each of `models`, the model ids the config's aliases route to it, found the way a
   * session would find them. A model it can run is left out. A problem a login or a credential would fix is marked
   * `missing: 'credential'`. `sail check` and `sail watch` ask before any run does.
   */
  checkModels?(options: AdapterOptions, env: Env, models: readonly string[]): Promise<readonly ModelProblem[]>;
  create(options: AdapterOptions, context: AdapterContext): A | Promise<A>;
}

export interface PortAdapters {
  ticketSource: TicketSource;
  codeHost: CodeHost;
  harness: Harness;
  workspace: WorkspacePort;
  jev: Jev;
}

/** The built-in adapters by name, each with one definition per port it fills. */
export type Builtins = Readonly<Record<string, { readonly [P in Port]?: AdapterDefinition<PortAdapters[P]> }>>;

/**
 * A port's operation table: a tuple typed so that a name its interface lacks fails, and so does an interface method
 * the table leaves out (`name` aside). The registry checks an adapter against it.
 */
type Operations<A, Listed extends readonly (keyof A)[]> =
  Exclude<keyof A, 'name' | Listed[number]> extends never
    ? Listed
    : { missing: Exclude<keyof A, 'name' | Listed[number]> };

function operations<A>() {
  return <const Listed extends readonly Exclude<keyof A, 'name'>[]>(listed: Listed & Operations<A, Listed>): Listed =>
    listed;
}

/** Each port's method names, `capabilities` included and `name` left out. */
export const PORT_OPERATIONS = {
  ticketSource: operations<Omit<TicketSource, 'scope'>>()([
    'parseKey',
    'get',
    'isDesignated',
    'canPickUp',
    'listDesignated',
    'list',
    'claim',
    'update',
    'comment',
    'create',
    'addLabel',
    'removeLabel',
    'relate',
    'edit',
    'attach',
    'hosts',
    'download',
    'capabilities',
  ]),
  codeHost: operations<CodeHost>()([
    'parseRef',
    'push',
    'openPullRequest',
    'listDesignated',
    'pullRequestFrom',
    'getPullRequest',
    'checks',
    'rerunChecks',
    'checkLog',
    'merge',
    'addLabel',
    'removeLabel',
    'comment',
    'updatePullRequest',
    'capabilities',
  ]),
  // `forget` is optional: a harness that keeps no session leaves it out.
  harness: operations<Omit<Harness, 'forget'>>()(['run', 'capabilities']),
  // `fastForward` and `commits` are optional: an adapter without a clone of its own, or that can't say what a run
  // committed, leaves them out.
  workspace: operations<Omit<WorkspacePort, 'fastForward' | 'commits'>>()([
    'repository',
    'lease',
    'releaseLease',
    'holder',
    'create',
    'readTree',
    'reopen',
    'diff',
    'release',
    'sweep',
    'branches',
    'removeBranch',
    'removeRunRef',
    'capabilities',
  ]),
  jev: operations<Jev>()(['ask', 'capabilities']),
} as const;

/** Each port's capabilities schema. */
export const PORT_CAPABILITIES: { readonly [P in Port]: z.ZodType } = {
  ticketSource: TicketSourceCapabilities,
  codeHost: CodeHostCapabilities,
  harness: HarnessCapabilities,
  workspace: WorkspaceCapabilities,
  jev: JevCapabilities,
};
