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

  expect(read).rejects.toThrow('runs past its length of 4 bytes');

  await read.catch(() => {});

  expect(cancelled).toStrictEqual(['cancelled']);
});
