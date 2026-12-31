import { expect, onTestFinished, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { claimFreePorts } from '@zgeoff/testing/process';
import type { Socket } from 'bun';
import { startStubBrokerGuestSocket } from './start-stub-broker-guest-socket';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const accepted = Promise.withResolvers<Socket>();
  const received = Promise.withResolvers<string>();

  const server = Bun.listen({
    hostname: '127.0.0.1',
    port: 0,
    socket: {
      open: (socket) => {
        accepted.resolve(socket);
      },
      data: (_socket, data) => {
        received.resolve(data.toString());
      },
    },
  });

  stack.defer(() => {
    server.stop(true);
  });

  return { stack, port: server.port, accepted: accepted.promise, received: received.promise };
}

test('it connects from the guest address it is given', async () => {
  const ctx = setupTest();

  await startStubBrokerGuestSocket(ctx.stack, { port: ctx.port, address: '127.0.0.2' });

  const socket = await ctx.accepted;

  expect(socket.remoteAddress).toBe('127.0.0.2');
});

test('it resolves the reply with every byte sent before the close', async () => {
  const ctx = setupTest();

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: ctx.port,
    address: '127.0.0.2',
  });

  const socket = await ctx.accepted;

  socket.write('first ');
  socket.end('second');

  await expect(guest.reply).resolves.toBe('first second');
});

test('it lists what has arrived while the connection is open', async () => {
  const ctx = setupTest();

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: ctx.port,
    address: '127.0.0.2',
  });

  const socket = await ctx.accepted;

  socket.write('first');

  await waitFor(() => {
    expect(guest.listReceived()).toStrictEqual(['first']);
  });
});

test('it sends what the test writes', async () => {
  const ctx = setupTest();

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: ctx.port,
    address: '127.0.0.2',
  });

  guest.write('CONNECT a.test:443 HTTP/1.1\r\n\r\n');

  await expect(ctx.received).resolves.toBe('CONNECT a.test:443 HTTP/1.1\r\n\r\n');
});

test('it sends the last bytes of a guest that ends', async () => {
  const ctx = setupTest();

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: ctx.port,
    address: '127.0.0.2',
  });

  guest.end('last');

  await expect(ctx.received).resolves.toBe('last');
});

test('it resolves the reply when the test closes the guest', async () => {
  const ctx = setupTest();

  const guest = await startStubBrokerGuestSocket(ctx.stack, {
    port: ctx.port,
    address: '127.0.0.2',
  });

  guest.close();

  await expect(guest.reply).resolves.toBe('');
});

test('it rejects when nothing listens on the port', async () => {
  const ctx = setupTest();

  await expect(
    startStubBrokerGuestSocket(ctx.stack, { port: claimFreePorts(1).take(), address: '127.0.0.2' }),
  ).rejects.toThrow();
});
