import { expect, test } from 'bun:test';
import { toGatedStream } from './to-gated-stream';

test('it cancels its source when the source runs past the blob length', async () => {
  const cancelled: string[] = [];

  const source = new ReadableStream<Uint8Array>({
    pull: (controller) => {
      controller.enqueue(new Uint8Array(8));
    },
    cancel: () => {
      cancelled.push('cancelled');
    },
  });

  const blob = {
    mediaType: 'application/vnd.impz.part.zfs-stream.v1',
    digest: `sha256:${'0'.repeat(64)}`,
    sizeBytes: 4,
  };

  const read = new Response(toGatedStream(blob, source)).arrayBuffer();

  await expect(read).rejects.toThrow('runs past its length of 4 bytes');

  await read.catch(() => {});

  expect(cancelled).toStrictEqual(['cancelled']);
});

test('it cancels its source at once when the reader cancels while the gate waits for bytes', async () => {
  const cancelled: string[] = [];
  const pulled = Promise.withResolvers<void>();

  const source = new ReadableStream<Uint8Array>({
    pull: () => {
      pulled.resolve();

      return new Promise<void>(() => {});
    },
    cancel: () => {
      cancelled.push('cancelled');
    },
  });

  const blob = {
    mediaType: 'application/vnd.impz.part.zfs-stream.v1',
    digest: `sha256:${'0'.repeat(64)}`,
    sizeBytes: 4,
  };

  const reader = toGatedStream(blob, source).getReader();
  const reading = reader.read();

  await pulled.promise;

  await reader.cancel();

  const read = await reading;

  expect(read).toStrictEqual({ done: true, value: undefined });
  expect(cancelled).toStrictEqual(['cancelled']);
});

test('it errors with the length violation when cancelling its source rejects', async () => {
  const source = new ReadableStream<Uint8Array>({
    pull: (controller) => {
      controller.enqueue(new Uint8Array(8));
    },
    cancel: () => Promise.reject(new Error('the sender is gone')),
  });

  const blob = {
    mediaType: 'application/vnd.impz.part.zfs-stream.v1',
    digest: `sha256:${'0'.repeat(64)}`,
    sizeBytes: 4,
  };

  const read = new Response(toGatedStream(blob, source)).arrayBuffer();

  await expect(read).rejects.toThrow('runs past its length of 4 bytes');
});
