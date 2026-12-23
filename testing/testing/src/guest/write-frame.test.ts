import { expect, mock, onTestFinished, test } from 'bun:test';
import { Socket, createServer } from 'node:net';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { writeFrame } from './write-frame';

test('it says that a frame was sent once the socket has sent it', async () => {
  const server = createServer((peer) => {
    peer.resume();
  });

  onTestFinished(() => {
    server.close();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });

  const address = server.address();

  invariant(address !== null && typeof address === 'object');

  const socket = new Socket();

  onTestFinished(() => {
    socket.destroy();
  });

  socket.connect(address.port, '127.0.0.1');

  const onSent = mock<() => void>();
  const isTaken = writeFrame(socket, new Uint8Array(1), onSent);

  await waitFor(() => {
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  expect(isTaken).toBeTrue();
});

test('it never says that a frame was sent when the write fails', async () => {
  const socket = new Socket();

  const failed = Promise.withResolvers<void>();

  socket.once('error', () => {
    failed.resolve();
  });

  const onSent = mock<() => void>();
  const isTaken = writeFrame(socket, new Uint8Array(1), onSent);

  socket.destroy(new Error('the peer went'));

  await failed.promise;

  expect(isTaken).toBeTrue();
  expect(onSent).not.toHaveBeenCalled();
});

test('it takes no frame for a socket that has ended', () => {
  const socket = new Socket();

  socket.destroy();

  const isTaken = writeFrame(socket, new Uint8Array(1));

  expect(isTaken).toBeFalse();
});
