// `GET /api/repos/<name>/cost`: the cost report of a registered clone, over the golden run each clone holds.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { appendFileSync, renameSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { type Dashboard, startDashboard } from '../../src/dashboard/server';
import { GOLDEN_RUN_ID, type Machine, machine } from '../helpers/dashboard';

let m: Machine;
const servers: Dashboard[] = [];
beforeEach(() => {
  m = machine();
});
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
  m.remove();
});

function start(): Dashboard {
  const started = startDashboard({ registryDir: m.registryDir, port: 0 });
  if ('refused' in started) throw new Error(`the dashboard refused to start: ${started.refused}`);
  servers.push(started);
  return started;
}

async function get(server: Dashboard, path: string) {
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, { headers: { 'X-Sail-Dashboard': '1' } });
  return { status: response.status, type: response.headers.get('content-type'), body: await response.text() };
}

test('the route answers the clone’s report as JSON, and the same body twice', async () => {
  const server = start();
  const first = await get(server, '/api/repos/alpha/cost');
  expect(first.status).toBe(200);
  expect(first.type).toStartWith('application/json');
  const report = JSON.parse(first.body);
  expect(report.totalUsd).toBeCloseTo(1.35, 9);
  expect(report.runs).toBe(1);
  expect(report.workflows[0].workflow).toBe('ticket-to-pr');
  expect(await get(server, '/api/repos/alpha/cost')).toEqual(first);
});

test('since=all counts every run, and since=7d leaves out a run that started long ago', async () => {
  const server = start();
  expect(JSON.parse((await get(server, '/api/repos/alpha/cost?since=all')).body).runs).toBe(1);
  expect(JSON.parse((await get(server, '/api/repos/alpha/cost?since=7d')).body)).toMatchObject({
    runs: 0,
    totalUsd: 0,
  });
});

test('since=today answers 200 and leaves out a run that started before local midnight', async () => {
  const server = start();
  const answer = await get(server, '/api/repos/alpha/cost?since=today');
  expect(answer.status).toBe(200);
  expect(JSON.parse(answer.body)).toMatchObject({ runs: 0, totalUsd: 0 });
});

test('a changed events file is read again after the cache holds the old fold', async () => {
  const server = start();
  await get(server, '/api/repos/alpha/cost');
  const line = JSON.stringify({ type: 'harness:session_end', key: 'x#1', turns: 1, usage: { costUsd: 1 } });
  appendFileSync(join(m.alpha.sailDir, '..', '.sail-runs', GOLDEN_RUN_ID, 'events.ndjson'), `${line}\n`);
  expect(JSON.parse((await get(server, '/api/repos/alpha/cost')).body).totalUsd).toBeCloseTo(2.35, 9);
});

test('a since it can’t read is 400, and an unknown repository is 404', async () => {
  const server = start();
  const bad = await get(server, '/api/repos/alpha/cost?since=soon');
  expect(bad.status).toBe(400);
  expect(JSON.parse(bad.body).error).toContain('--since');
  expect((await get(server, '/api/repos/nope/cost')).status).toBe(404);
});

test('a run whose events file links out of it is skipped, and nothing of the linked file is served', async () => {
  const server = start();
  const runDir = join(m.alpha.sailDir, '..', '.sail-runs', GOLDEN_RUN_ID);
  const outside = join(m.alpha.sailDir, '..', 'outside.ndjson');
  renameSync(join(runDir, 'events.ndjson'), outside);
  symlinkSync(outside, join(runDir, 'events.ndjson'));
  const answer = await get(server, '/api/repos/alpha/cost');
  expect(answer.status).toBe(200);
  expect(JSON.parse(answer.body)).toMatchObject({ runs: 0, skipped: 1, totalUsd: 0, models: [] });
});
