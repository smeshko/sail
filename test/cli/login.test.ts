// `sail login codex`, in process through run(): pi's Codex OAuth, finished from the redirect URL on stdin (stdin is not a
// terminal here), OpenAI's token endpoint answered by a stubbed fetch, and the keychain a stand-in `security`.
import { afterAll, afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { untilAborted } from '../../src/cli/commands/login';
import { EXIT_OK, EXIT_REFUSED } from '../../src/cli/exit-codes';
import { codexJwt, fakeKeychain } from '../helpers/pi';
import { rejection } from '../helpers/ports';
import { runCaptured } from '../helpers/run-captured';

const base = mkdtempSync(join(tmpdir(), 'sail-test-login-'));
let made = 0;
afterAll(() => rmSync(base, { recursive: true, force: true }));

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/** OpenAI's auth endpoints, answering every request with `response`: what was sent is kept. */
function openai(response: () => Response): string[] {
  const sent: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    sent.push(`${String(url)} ${String(init?.body)}`);
    return response();
  }) as typeof fetch;
  return sent;
}

const REDIRECT = 'http://localhost:1455/auth/callback?code=the-code';

test('sail login codex prints the authorize URL, takes the redirect on stdin, and keeps the login in the keychain', async () => {
  const keychain = fakeKeychain(join(base, String(++made)));
  const access = codexJwt('acct-1');
  const sent = openai(() => Response.json({ access_token: access, refresh_token: 'refresh-1', expires_in: 3600 }));
  const before = Date.now();
  const { code, stdout, stderr } = await runCaptured(['login', 'codex'], process.cwd(), {
    env: keychain.env,
    stdin: `${REDIRECT}\n`,
  });
  const held = keychain.held() as Record<string, unknown>;
  const lines = stdout.split('\n');
  expect({
    code,
    stderr,
    first: lines[0],
    authorize: lines[1]?.startsWith('https://auth.openai.com/oauth/authorize?'),
    last: lines.at(-2),
    exchanged: sent.some((request) => request.includes('code=the-code')),
    held: { ...held, access: held.access === access, expires: Number(held.expires) >= before + 3_000_000 } as unknown,
  }).toEqual({
    code: EXIT_OK,
    stderr: '',
    first: 'sail login: log in to ChatGPT in the browser:',
    authorize: true,
    last: "sail login: logged in to Codex; pi's openai-codex models use it",
    exchanged: true,
    held: { type: 'oauth', access: true, refresh: 'refresh-1', expires: true, accountId: 'acct-1' },
  });
});

test('a code OpenAI refuses, and a keychain that refuses the login, each exit 3 naming why and keep nothing', async () => {
  const refusedCode = fakeKeychain(join(base, String(++made)));
  openai(() => new Response('bad code', { status: 400 }));
  const exchange = await runCaptured(['login', 'codex'], process.cwd(), { env: refusedCode.env, stdin: REDIRECT });

  const locked = fakeKeychain(join(base, String(++made)), { FAKE_KEYCHAIN_REFUSE: 'User interaction is not allowed.' });
  openai(() => Response.json({ access_token: codexJwt('acct-1'), refresh_token: 'r', expires_in: 3600 }));
  const keychain = await runCaptured(['login', 'codex'], process.cwd(), { env: locked.env, stdin: REDIRECT });
  expect({
    codes: [exchange.code, keychain.code],
    failed: [exchange.stderr.startsWith('sail login: the Codex login failed: '), exchange.stderr.includes('400')],
    keychain: keychain.stderr,
    held: [refusedCode.held(), locked.held()],
  }).toEqual({
    codes: [EXIT_REFUSED, EXIT_REFUSED],
    failed: [true, true],
    keychain:
      'sail login: the Codex login failed: Credential store modify failed for openai-codex: the keychain refused the Codex login: User interaction is not allowed.\n',
    held: [undefined, undefined],
  });
});

test('sail login codex --device asks OpenAI for a device code instead of opening the browser', async () => {
  const keychain = fakeKeychain(join(base, String(++made)));
  const sent = openai(() => new Response('unavailable', { status: 503 }));
  const { code, stdout } = await runCaptured(['login', 'codex', '--device'], process.cwd(), { env: keychain.env });
  expect({
    code,
    browser: stdout.includes('authorize'),
    device: sent.some((request) => request.includes('device')),
  }).toEqual({
    code: EXIT_REFUSED,
    browser: false,
    device: true,
  });
});

test('sail login with nothing, or with an unknown name, exits 3 naming codex and copilot', async () => {
  const none = await runCaptured(['login']);
  const other = await runCaptured(['login', 'claude']);
  expect([none.code, none.stderr, other.code, other.stderr]).toEqual([
    EXIT_REFUSED,
    'sail login: name what to log in to: codex or copilot\n',
    EXIT_REFUSED,
    "sail login: no login for 'claude': codex and copilot are the ones\n",
  ]);
});

const COPILOT_TOKEN = 'tid=1;exp=2;proxy-ep=proxy.individual.githubcopilot.com';

/** GitHub's Copilot login endpoints, answered by URL; `deviceStatus` is what the device-code endpoint answers with. */
function github(deviceStatus = 200): string[] {
  const sent: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    sent.push(url);
    if (url.includes('/login/device/code')) {
      if (deviceStatus !== 200) return new Response('unavailable', { status: deviceStatus });
      return Response.json({
        device_code: 'dc',
        user_code: 'ABCD-1234',
        verification_uri: 'https://github.com/login/device',
        interval: 1,
        expires_in: 900,
      });
    }
    if (url.includes('/login/oauth/access_token')) return Response.json({ access_token: 'gho_1' });
    if (url.includes('copilot_internal/v2/token')) {
      return Response.json({ token: COPILOT_TOKEN, expires_at: Math.floor(Date.now() / 1000) + 3600 });
    }
    if (url.endsWith('/models')) {
      return Response.json({
        data: [
          {
            id: 'gemini-4-neon',
            model_picker_enabled: true,
            policy: { state: 'enabled' },
            capabilities: { supports: { tool_calls: true } },
          },
        ],
      });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return sent;
}

test('sail login copilot shows the device code and keeps the login in its own keychain item', async () => {
  const keychain = fakeKeychain(join(base, String(++made)));
  github();
  const plain = await runCaptured(['login', 'copilot'], process.cwd(), { env: keychain.env });
  const held = keychain.held('sail-github-copilot') as Record<string, unknown>;
  const lines = plain.stdout.split('\n');
  const codex = keychain.held();
  const device = await runCaptured(['login', 'copilot', '--device'], process.cwd(), { env: keychain.env });
  expect({
    code: plain.code,
    stderr: plain.stderr,
    shown: lines.includes('sail login: open https://github.com/login/device and enter ABCD-1234'),
    last: lines.at(-2),
    held: { ...held, expires: typeof held.expires } as unknown,
    codex,
    device: [device.code, device.stdout.split('\n').at(-2)],
  }).toEqual({
    code: EXIT_OK,
    stderr: '',
    shown: true,
    last: "sail login: logged in to Copilot; pi's github-copilot models use it",
    held: {
      type: 'oauth',
      refresh: 'gho_1',
      access: COPILOT_TOKEN,
      expires: 'number',
      availableModelIds: ['gemini-4-neon'],
      availableClassifierModelIds: [],
    },
    codex: undefined,
    device: [EXIT_OK, "sail login: logged in to Copilot; pi's github-copilot models use it"],
  });
});

test('a device-code endpoint that answers 503 exits 3 naming the Copilot login, and keeps nothing', async () => {
  const keychain = fakeKeychain(join(base, String(++made)));
  github(503);
  const { code, stderr } = await runCaptured(['login', 'copilot'], process.cwd(), { env: keychain.env });
  expect({
    code,
    stderr: stderr.startsWith('sail login: the Copilot login failed: '),
    held: keychain.held('sail-github-copilot'),
  }).toEqual({ code: EXIT_REFUSED, stderr: true, held: undefined });
});

test("in a terminal the pasted-code prompt never answers: it rejects once pi aborts it, as the browser's callback won", async () => {
  const controller = new AbortController();
  const waiting = untilAborted(controller.signal);
  const early = await Promise.race([waiting.then(() => 'answered'), Bun.sleep(20).then(() => 'waiting')]);
  controller.abort(new Error('callback won'));
  expect({ early, aborted: String(await rejection(waiting)) }).toEqual({
    early: 'waiting',
    aborted: 'Error: callback won',
  });
});
