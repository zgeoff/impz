import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const folder = await mkdtemp(join(tmpdir(), 'impd-dashboard-'));

  stack.defer(() => rm(folder, { recursive: true, force: true }));

  await writeFile(join(folder, 'index.html'), '<!doctype html><title>imp</title>');

  const harness = await startTestImpd(stack, { env: { IMP_DASHBOARD_DIR: folder } });

  return {
    api: harness.impd.api,
    send: (method: string, path: string) =>
      fetch(new URL(path, harness.url), { method, redirect: 'manual' }),
  };
}

test('it redirects the root to the dashboard', async () => {
  const ctx = await setupTest();
  const response = await ctx.send('GET', '/');

  expect({ status: response.status, to: response.headers.get('location') }).toStrictEqual({
    status: 302,
    to: '/ui/',
  });
});

test.each([['/ui'], ['/ui/'], ['/ui/imps/box']])(
  'it answers %s with the shell, and asks for no credential',
  async (path) => {
    const ctx = await setupTest();
    const response = await ctx.send('GET', path);

    expect({ status: response.status, body: await response.text() }).toStrictEqual({
      status: 200,
      body: '<!doctype html><title>imp</title>',
    });
  },
);

test('it answers a HEAD of a page with its headers alone', async () => {
  const ctx = await setupTest();
  const response = await ctx.send('HEAD', '/ui/imps/box');

  expect({
    status: response.status,
    cache: response.headers.get('cache-control'),
    body: await response.text(),
  }).toStrictEqual({ status: 200, cache: 'no-cache', body: '' });
});

test.each([
  ['POST', '/'],
  ['POST', '/ui/'],
  ['GET', '/uix'],
])('it answers %s %s with 404', async (method, path) => {
  const ctx = await setupTest();
  const response = await ctx.send(method, path);

  expect(response.status).toBe(404);
});

test('it leaves the root of the public listener to MCP, which refuses it with no public address set', async () => {
  const ctx = await setupTest();
  const answer = await ctx.api.routes.publicHttp(new Request('http://impd.test/'), null);

  expect({
    status: answer?.response.status,
    location: answer?.response.headers.get('location'),
  }).toStrictEqual({ status: 403, location: null });
});

test.each([['/ui/'], ['/ui/imps/box']])('it leaves %s off the public listener', async (path) => {
  const ctx = await setupTest();
  const answer = await ctx.api.routes.publicHttp(new Request(`http://impd.test${path}`), null);

  expect(answer).toBeNull();
});

test('it answers /health beside the dashboard', async () => {
  const ctx = await setupTest();
  const response = await ctx.send('GET', '/health');
  const body: unknown = await response.json();

  expect(body).toStrictEqual({ status: 'ok', ready: true, warnings: expect.toBeArray() });
});

test('it keeps the API behind its auth beside the dashboard', async () => {
  const ctx = await setupTest();
  const response = await ctx.send('POST', '/rpc/imps/list');

  expect(response.status).toBe(401);
});
