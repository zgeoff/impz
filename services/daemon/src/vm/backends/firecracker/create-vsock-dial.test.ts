import { expect, onTestFinished, test } from 'bun:test';
import { linkSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { AgentDialError } from '../../imps-contract/agent-dial-error';
import { createVsockDial } from './create-vsock-dial';

async function setupTest() {
  const directory = await mkdtemp('/var/tmp/imp-vsock-dial-');

  onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  const vsockSocket = join(directory, 'vsock.sock');
  const received = Promise.withResolvers<void>();

  // a server that takes the connection and never answers its CONNECT
  const server = createServer((socket) => {
    socket.on('data', () => {
      received.resolve();
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(vsockSocket, resolve);
  });

  onTestFinished(() => {
    server.close();
  });

  return { dial: createVsockDial({ vsockSocket }), connectSent: received.promise };
}

test('it rejects an abort while it waits for OK with the stage awaiting-ok and the elapsed ms', async () => {
  const ctx = await setupTest();

  const abort = new AbortController();

  const connecting = ctx.dial.connect(1024, abort.signal);
  const settled = Promise.allSettled([connecting]);

  await ctx.connectSent;

  abort.abort();

  const [result] = await settled;

  expect(result).toStrictEqual({
    status: 'rejected',
    reason: expect.objectContaining({
      name: 'AgentDialError',
      stage: 'awaiting-ok',
      elapsedMs: expect.toBeWithin(0, 5000),
      message: expect.stringMatching(
        /^vsock handshake abandoned \(at the awaiting-ok stage after \d+ ms\)$/u,
      ),
    }),
  });

  expect(result.status === 'rejected' && result.reason instanceof AgentDialError).toBeTrue();
});

test('it rejects an abort before the socket connects with the stage connecting', async () => {
  const ctx = await setupTest();

  const abort = new AbortController();

  const connecting = ctx.dial.connect(1024, abort.signal);

  abort.abort();

  await expect(connecting).rejects.toMatchObject({
    stage: 'connecting',
    elapsedMs: expect.toBeWithin(0, 5000),
  });
});

test('it rejects a signal that is already aborted with the stage connecting', async () => {
  const ctx = await setupTest();
  const [result] = await Promise.allSettled([ctx.dial.connect(1024, AbortSignal.abort())]);

  expect(result).toStrictEqual({
    status: 'rejected',
    reason: expect.objectContaining({
      name: 'AgentDialError',
      stage: 'connecting',
      elapsedMs: 0,
      message: 'vsock handshake abandoned (at the connecting stage after 0 ms)',
    }),
  });
});

test('it rejects a refused connection with the stage connecting and the socket error as cause', async () => {
  const directory = await mkdtemp('/var/tmp/imp-vsock-refused-');

  onTestFinished(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  const listenPath = join(directory, 'listen.sock');
  const vsockSocket = join(directory, 'vsock.sock');
  const server = createServer();

  onTestFinished(() => {
    server.close();
  });

  await new Promise<void>((resolve) => {
    server.listen(listenPath, resolve);
  });

  // a second name for the socket file outlives the server, so nothing listens behind it
  linkSync(listenPath, vsockSocket);

  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });

  const [result] = await Promise.allSettled([createVsockDial({ vsockSocket }).connect(1024)]);

  expect(result).toStrictEqual({
    status: 'rejected',
    reason: expect.objectContaining({
      name: 'AgentDialError',
      stage: 'connecting',
      elapsedMs: expect.toBeWithin(0, 5000),
      cause: expect.objectContaining({ code: 'ECONNREFUSED' }),
    }),
  });
});
