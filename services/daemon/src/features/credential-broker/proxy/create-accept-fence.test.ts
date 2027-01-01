import { expect, onTestFinished, test } from 'bun:test';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import invariant from 'tiny-invariant';
import { createAcceptFence } from './create-accept-fence';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const accepted: Socket[] = [];
  const marker = Promise.withResolvers<Socket>();

  const server = createServer((socket) => {
    accepted.push(socket);
    marker.resolve(socket);
  });

  stack.defer(() => {
    for (const socket of accepted) {
      socket.destroy();
    }

    server.close();
  });

  const listening = Promise.withResolvers<void>();

  server.listen(0, '127.0.0.1', listening.resolve);

  await listening.promise;

  const address = server.address();

  invariant(typeof address === 'object' && address !== null, 'the server has no port');

  return { fence: createAcceptFence(), port: address.port, marker: marker.promise };
}

test('#flush returns once the listener notes the drain connection by its address and port', async () => {
  const ctx = await setupTest();

  const flushed = ctx.fence.flush(ctx.port, AbortSignal.timeout(5000));

  const socket = await ctx.marker;

  ctx.fence.noteAccepted(socket.remoteAddress, socket.remotePort);

  await expect(flushed).resolves.toBeUndefined();
});

test('#flush keeps waiting when a connection from another address has the same port', async () => {
  const ctx = await setupTest();

  const flushed = ctx.fence.flush(ctx.port, AbortSignal.timeout(300));

  const socket = await ctx.marker;

  ctx.fence.noteAccepted('127.0.0.2', socket.remotePort);

  await expect(flushed).rejects.toThrow(/in time/v);
});
