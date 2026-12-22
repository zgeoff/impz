import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { createStubRegistry } from './create-stub-registry';

function setupTest() {
  return {
    registry: createStubRegistry(),
    signal: new AbortController().signal,
    blob: {
      mediaType: 'application/vnd.impz.part.disk.v1',
      digest: `sha256:${'cd'.repeat(32)}`,
      sizeBytes: 5,
    },
  };
}

test('#createStubRegistry stalls only the blob-get of the media type it names', async () => {
  const ctx = setupTest();

  const stalled = ctx.registry.createRepository({
    command: 'blob-get',
    mediaType: 'application/vnd.impz.part.',
  });

  const manifest = { ...ctx.blob, mediaType: 'application/vnd.oci.image.manifest.v1+json' };

  await stalled.putBlob(manifest, new Response('bytes').body ?? new ReadableStream(), ctx.signal);

  const body = await stalled.openBlob(manifest, ctx.signal);

  const text = await new Response(body).text();

  expect({ text, isStalled: ctx.registry.probeStalled() }).toStrictEqual({
    text: 'bytes',
    isStalled: false,
  });
});

test('#createStubRegistry leaves a stalled blob-get running until its signal aborts', async () => {
  const ctx = setupTest();

  const controller = new AbortController();

  const stalled = ctx.registry.createRepository({ command: 'blob-get' });

  const body = await stalled.openBlob(ctx.blob, controller.signal);

  const reading = new Response(body).text();

  await waitFor(() => {
    expect(ctx.registry.probeStalled()).toBe(true);
  });

  const pid = ctx.registry.readPid();

  controller.abort();

  await expect(reading).rejects.toThrow('oci-fetch blob-get exited');

  await waitFor(() => {
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
