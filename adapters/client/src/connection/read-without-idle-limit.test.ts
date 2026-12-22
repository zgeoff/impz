import { expect, onTestFinished, test } from 'bun:test';
import { gzipSync } from 'node:zlib';
import { startStubSilentOrigin } from '@impz/daemon/test-utils';
import { readWithoutIdleLimit } from './read-without-idle-limit';

test('it sends the caller’s method, headers and body, and hands back the answer', async () => {
  const received = Promise.withResolvers<unknown>();

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: async (request) => {
      received.resolve({
        method: request.method,
        path: new URL(request.url).pathname,
        sample: request.headers.get('x-sample'),
        body: await request.text(),
      });

      return new Response('the answer', { status: 201 });
    },
  });

  onTestFinished(() => server.stop(true));

  const response = await readWithoutIdleLimit(`http://127.0.0.1:${String(server.port)}/call`, {
    method: 'POST',
    headers: { 'x-sample': 'kept' },
    body: 'the request',
  });

  const body = await response.text();
  const request = await received.promise;

  expect({ status: response.status, body }).toStrictEqual({ status: 201, body: 'the answer' });

  expect(request).toStrictEqual({
    method: 'POST',
    path: '/call',
    sample: 'kept',
    body: 'the request',
  });
});

test('it hands back a compressed answer as it came when the caller turns off decompression', async () => {
  const compressed = gzipSync('the answer');

  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: () => new Response(compressed, { headers: { 'content-encoding': 'gzip' } }),
  });

  onTestFinished(() => server.stop(true));

  const response = await readWithoutIdleLimit(
    new Request(`http://127.0.0.1:${String(server.port)}/`),
    { decompress: false },
  );

  const body = await response.bytes();

  expect(body).toStrictEqual(new Uint8Array(compressed));
});

test('it ends the request when the caller’s signal aborts', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const origin = startStubSilentOrigin(stack);

  const caller = new AbortController();

  const call = readWithoutIdleLimit(`${origin.origin}/long`, {
    method: 'POST',
    body: 'the request',
    signal: caller.signal,
  });

  await origin.longHeld;

  caller.abort();

  await expect(call).rejects.toMatchObject({ name: 'AbortError' });
  await expect(origin.longGone).toResolve();
});
