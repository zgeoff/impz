import { expect, onTestFinished, test } from 'bun:test';
import { createServer } from 'node:net';
import type { Socket } from 'node:net';
import { claimFreePorts } from '@zgeoff/testing/process';
import { startStubBrokerGuestSocket } from '../../../test-utils/features/start-stub-broker-guest-socket';
import { MAX_HEAD_BYTES } from './connect-head';
import { readConnectHead } from './read-connect-head';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const accepted = Promise.withResolvers<Socket>();
  const listening = Promise.withResolvers<void>();
  const server = createServer(accepted.resolve);
  const port = claimFreePorts(1).take();

  server.listen(port, '127.0.0.1', listening.resolve);

  await listening.promise;

  stack.defer(() => {
    server.close();
  });

  const guest = await startStubBrokerGuestSocket(stack, { port, address: '127.0.0.1' });
  const socket = await accepted.promise;

  stack.defer(() => {
    socket.destroy();
  });

  return { guest, socket };
}

test('it gives the head and what came behind it', async () => {
  const ctx = await setupTest();

  const reading = readConnectHead(ctx.socket, new AbortController().signal);

  ctx.guest.write('CONNECT host.test:22 HTTP/1.1\r\n\r\nSSH-2.0');

  const read = await reading;

  expect({ head: read?.head, rest: Buffer.from(read?.rest ?? []).toString() }).toStrictEqual({
    head: 'CONNECT host.test:22 HTTP/1.1\r\n\r\n',
    rest: 'SSH-2.0',
  });
});

test('it gives null for a guest that leaves in the middle of its head', async () => {
  const ctx = await setupTest();

  const reading = readConnectHead(ctx.socket, new AbortController().signal);

  ctx.guest.end('CONNECT host.test:22');

  await expect(reading).resolves.toBeNull();
});

test('it gives null for a head that is too long', async () => {
  const ctx = await setupTest();

  const reading = readConnectHead(ctx.socket, new AbortController().signal);

  ctx.guest.write('a'.repeat(MAX_HEAD_BYTES + 1));

  await expect(reading).resolves.toBeNull();
});

test('it gives null when the deadline passes first', async () => {
  const ctx = await setupTest();

  const deadline = new AbortController();

  const reading = readConnectHead(ctx.socket, deadline.signal);

  deadline.abort();

  await expect(reading).resolves.toBeNull();
});
