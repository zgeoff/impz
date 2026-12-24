import { expect, onTestFinished, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { startStubStalledSocketApp } from './start-stub-stalled-socket-app';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return { stack };
}

test('it opens a WebSocket and leaves what the client sends unread', async () => {
  const ctx = setupTest();

  const app = await startStubStalledSocketApp(ctx.stack);

  const socket = new WebSocket(`ws://127.0.0.1:${String(app.port)}/`);

  ctx.stack.defer(() => {
    socket.terminate();
  });

  await waitFor(() => {
    expect(socket.readyState).toBe(WebSocket.OPEN);
  });

  // more than the kernel holds for a connection
  socket.send(new Uint8Array(8 * 1024 * 1024));

  // a later event on another connection shows that the app had its chance to read
  const second = new WebSocket(`ws://127.0.0.1:${String(app.port)}/`);

  ctx.stack.defer(() => {
    second.terminate();
  });

  await waitFor(() => {
    expect(second.readyState).toBe(WebSocket.OPEN);
  });

  expect(socket.bufferedAmount).toBePositive();
});
