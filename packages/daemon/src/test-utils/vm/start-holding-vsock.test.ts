import { expect, onTestFinished, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { startHoldingVsock } from './start-holding-vsock';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  const directory = await mkdtemp('/var/tmp/imp-holding-vsock-');

  onTestFinished(async () => {
    await stack.disposeAsync();

    await rm(directory, { recursive: true, force: true });
  });

  return { stack, path: join(directory, 'vsock.sock') };
}

test('it resolves each connection once its CONNECT line has arrived', async () => {
  const ctx = await setupTest();

  const vsock = await startHoldingVsock(ctx.path, {
    connections: 2,
    stack: ctx.stack,
  });

  const clients = [createConnection(ctx.path), createConnection(ctx.path)];

  onTestFinished(() => {
    for (const client of clients) {
      client.destroy();
    }
  });

  for (const client of clients) {
    client.write('CONNECT 1024\n');
  }

  const sockets = await vsock.connected;

  expect(sockets).toHaveLength(2);
});

test('it destroys the connections it holds when its stack disposes', async () => {
  const ctx = await setupTest();

  const vsock = await startHoldingVsock(ctx.path, {
    connections: 1,
    stack: ctx.stack,
  });

  const client = createConnection(ctx.path);

  onTestFinished(() => {
    client.destroy();
  });

  const closed = new Promise<void>((resolve) => {
    client.once('close', () => {
      resolve();
    });
  });

  client.write('CONNECT 1024\n');

  await vsock.connected;

  await ctx.stack.disposeAsync();

  await expect(closed).toResolve();
});
