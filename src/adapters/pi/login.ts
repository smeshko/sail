// The keychain logins: a ChatGPT subscription's OAuth tokens, which pi's `openai-codex` provider runs on, and a GitHub
// Copilot subscription's, which its `github-copilot` provider runs on. `sail login codex` and `sail login copilot` write
// them to sail's own item per login in the macOS keychain, apart from the Codex CLI's and pi's logins, and a session
// reads them back through this credential store. pi refreshes the access token when it has under five minutes left,
// inside the store's `modify`. A Codex refresh token is good for one refresh, so `modify` holds a lock file per login
// that every sail process waits on, and the new credential is in the keychain before the lock is let go.

import { linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import type { Credential, CredentialStore } from '@earendil-works/pi-ai';
import { z } from 'zod';
import { NOT_FOUND, type Security, type SecurityEnd, systemSecurity } from '../../engine/keychain';
import { isAlive } from '../../engine/process';
import type { Env } from '../../ports/adapter';

/** One login: the pi provider it is the credential of, and the keychain item's service (the account is the user's). */
export interface Login {
  readonly name: 'codex' | 'copilot';
  readonly provider: string;
  readonly service: string;
  /** How messages call it: `Codex`. */
  readonly title: string;
  /** Whose account `sail login` says it logs in to. */
  readonly account: string;
}

export const LOGINS: readonly Login[] = [
  { name: 'codex', provider: 'openai-codex', service: 'sail-openai-codex', title: 'Codex', account: 'ChatGPT' },
  { name: 'copilot', provider: 'github-copilot', service: 'sail-github-copilot', title: 'Copilot', account: 'GitHub' },
];

/** The login `sail login <name>` is for. */
export const loginNamed = (name: string | undefined): Login | undefined => LOGINS.find((login) => login.name === name);

/** The login that is the credential of pi's `provider`. */
export const loginOf = (provider: string): Login | undefined => LOGINS.find((login) => login.provider === provider);

/** A refusal that a login or a credential variable would fix. */
export class MissingCredential extends Error {}

export const noLogin = (login: Login): string =>
  `no ${login.title} login in the keychain: run sail login ${login.name}`;

const LOCK_WAIT_MS = 30_000;
const LOCK_POLL_MS = 100;

export { type Security, type SecurityEnd, systemSecurity };

/** pi's OAuth credential, as the keychain item holds it. */
const OAuthCredential = z.looseObject({
  type: z.literal('oauth'),
  access: z.string().min(1),
  refresh: z.string().min(1),
  expires: z.number(),
});

export interface LockOptions {
  readonly waitMs?: number;
  readonly pollMs?: number;
  /** What the refusal calls the lock's subject: `the login`. */
  readonly what?: string;
}

/**
 * Runs `fn` holding the lock `file`, which names its holder's pid. The file appears whole, linked from a temp file, so a
 * waiter never reads it half written. A lock whose pid is dead is removed and taken; one a live process holds past
 * `waitMs` is refused, naming it.
 */
export async function withLock<T>(file: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}`;
  writeFileSync(temp, `${process.pid}\n`, { mode: 0o600 });
  const deadline = Date.now() + (options.waitMs ?? LOCK_WAIT_MS);
  try {
    for (;;) {
      try {
        linkSync(temp, file);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const holder = holderOf(file);
      if (holder !== undefined && !isAlive(holder)) {
        rmSync(file, { force: true });
        continue;
      }
      if (Date.now() >= deadline)
        throw new Error(`${options.what ?? 'the login'} stayed locked by pid ${holder ?? '?'}: ${file}`);
      await Bun.sleep(options.pollMs ?? LOCK_POLL_MS);
    }
  } finally {
    rmSync(temp, { force: true });
  }
  try {
    return await fn();
  } finally {
    rmSync(file, { force: true });
  }
}

/** The pid in lock `file`, or undefined when it is gone or holds none. */
function holderOf(file: string): number | undefined {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const pid = Number(text.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

export interface KeychainStoreOptions {
  readonly login: Login;
  readonly account: string;
  readonly security: Security;
  readonly lockFile: string;
  readonly lock?: LockOptions;
}

/**
 * pi's credential store over the keychain item of `login.service` and `account`, holding that login's provider and
 * nothing else. The item is written with `-w` on `security`'s command line: its interactive mode cuts a line at 4096
 * bytes, shorter than a login. Only the user's own processes can read that, and they can read the item too.
 */
export function keychainStore(options: KeychainStoreOptions): CredentialStore {
  const { account, security, login } = options;
  const lock = { ...options.lock, what: `the ${login.title} login` };
  const refused = (end: SecurityEnd) =>
    new Error(`the keychain refused the ${login.title} login: ${end.stderr.trim()}`);
  const only = (providerId: string) => {
    if (providerId !== login.provider) {
      throw new Error(`the keychain holds the ${login.title} login, not ${providerId}'s`);
    }
  };
  /** The login, or undefined when there is none; an item that isn't one throws unless `unreadable` is `none`. */
  async function read(unreadable: 'throw' | 'none' = 'throw'): Promise<Credential | undefined> {
    const end = await security(['find-generic-password', '-a', account, '-s', login.service, '-w']);
    if (end.exitCode === NOT_FOUND) return undefined;
    if (end.exitCode !== 0) throw refused(end);
    let parsed: unknown;
    try {
      parsed = JSON.parse(end.stdout.trim());
    } catch {
      parsed = undefined;
    }
    const credential = OAuthCredential.safeParse(parsed);
    if (!credential.success) {
      if (unreadable === 'none') return undefined;
      throw new MissingCredential(
        `the keychain's ${login.service} item is not a ${login.title} login: run sail login ${login.name}`,
      );
    }
    return credential.data;
  }
  async function write(credential: Credential): Promise<void> {
    const end = await security([
      'add-generic-password',
      '-U',
      '-a',
      account,
      '-s',
      login.service,
      '-l',
      `sail: ${login.title} login`,
      '-w',
      JSON.stringify(credential),
    ]);
    if (end.exitCode !== 0) throw refused(end);
  }
  return {
    async read(providerId) {
      return providerId === login.provider ? read() : undefined;
    },
    async list() {
      const held = await read();
      return held === undefined ? [] : [{ providerId: login.provider, type: held.type }];
    },
    async modify(providerId, fn) {
      only(providerId);
      return withLock(
        options.lockFile,
        async () => {
          // An item that isn't a login is no current one: a new login replaces it.
          const current = await read('none');
          const next = await fn(current);
          if (next === undefined) return current;
          await write(next);
          return next;
        },
        lock,
      );
    },
    async delete(providerId) {
      only(providerId);
      await withLock(
        options.lockFile,
        async () => {
          const end = await security(['delete-generic-password', '-a', account, '-s', login.service]);
          if (end.exitCode !== 0 && end.exitCode !== NOT_FOUND) throw refused(end);
        },
        lock,
      );
    },
  };
}

/** The keychain item's account: the user's name. */
export const accountOf = (env: Env): string => env.USER || userInfo().username;

/** The user's `login` in the keychain, through the `security` on `env`'s PATH, locked under `~/.sail/locks`. */
export function keychainLoginStore(login: Login, env: Env): CredentialStore {
  return keychainStore({
    login,
    account: accountOf(env),
    security: systemSecurity(env),
    // Stays in ~/.sail/locks whatever SAIL_HOME is: it guards the per-user keychain item every sail shares.
    lockFile: join(homedir(), '.sail', 'locks', `${login.provider}.lock`),
  });
}
