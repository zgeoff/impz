import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import type { OciIndex } from '../../features/moves/sets/types';
import { createStubRegistry } from '../../test-utils/imp-ops/create-stub-registry';
import { createRegistryRepository } from './create-registry-repository';
import type { SpawnRegistryStandIn } from './create-registry-repository';

function setupTest() {
  const registry = createStubRegistry();

  return {
    registry,
    repository: registry.createRepository(),
    signal: new AbortController().signal,
    blob: {
      mediaType: 'application/vnd.impz.part.disk.v1',
      digest: `sha256:${'ab'.repeat(32)}`,
      sizeBytes: 5,
    },
    toStream: (text: string): ReadableStream<Uint8Array> =>
      new Response(text).body ?? new ReadableStream(),
  };
}

test('it stores a blob and reads back its bytes, naming the repository of the setting', async () => {
  const ctx = setupTest();

  const before = await ctx.repository.hasBlob(ctx.blob, ctx.signal);

  await ctx.repository.putBlob(ctx.blob, ctx.toStream('bytes'), ctx.signal);

  const after = await ctx.repository.hasBlob(ctx.blob, ctx.signal);
  const body = await ctx.repository.openBlob(ctx.blob, ctx.signal);

  const text = await new Response(body).text();

  const target = `registry.example/impz/artifacts ${ctx.blob.digest}`;

  expect({ before, after, text, calls: ctx.registry.readCalls() }).toStrictEqual({
    before: false,
    after: true,
    text: 'bytes',
    calls: [
      `blob-has ${target} ${ctx.blob.mediaType}`,
      `blob-put ${target} 5 ${ctx.blob.mediaType}`,
      `blob-has ${target} ${ctx.blob.mediaType}`,
      `blob-get ${target} ${ctx.blob.mediaType}`,
    ],
  });
});

test('it fails the stream of a blob that the registry lacks', async () => {
  const ctx = setupTest();

  const stream = await ctx.repository.openBlob(ctx.blob, ctx.signal);

  await expect(new Response(stream).text()).rejects.toThrow(
    `the registry has no blob ${ctx.blob.digest}`,
  );
});

test('it writes an index and reads it back, and reads a missing index as undefined', async () => {
  const ctx = setupTest();

  const index: OciIndex = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [],
    annotations: { 'example.note': 'x' },
  };

  const before = await ctx.repository.readIndex('move/ticket-1', ctx.signal);

  await ctx.repository.putIndex('move/ticket-1', index, ctx.signal, 'set:test');

  const after = await ctx.repository.readIndex('move/ticket-1', ctx.signal);

  expect({ before, after }).toStrictEqual({ before: undefined, after: index });
});

test.each([
  ['a name that is already a tag', 'set-1.a', 'set-1.a'],
  ['a slash', 'move/ticket-1', 'move_2fticket-1'],
  ['an underscore', 'a_b', 'a_5fb'],
])('it writes the index of %s under an OCI tag', async (_name, name, tag) => {
  const ctx = setupTest();

  const index: OciIndex = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [],
    annotations: {},
  };

  await ctx.repository.putIndex(name, index, ctx.signal, 'set:test');

  expect(ctx.registry.readCalls()).toStrictEqual([
    `index-put registry.example/impz/artifacts ${tag}`,
  ]);
});

test('it refuses an index name that cannot be a tag', async () => {
  const ctx = setupTest();

  const writing = ctx.repository.putIndex(
    '-set',
    {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [],
      annotations: {},
    },
    ctx.signal,
    'set:test',
  );

  await expect(writing).rejects.toThrow('cannot name a registry tag');
});

test('it ends the oci-fetch process of an index read that stalls when the operation aborts', async () => {
  const ctx = setupTest();

  const controller = new AbortController();

  const stalled = ctx.registry.createRepository({ command: 'index-get' });
  const reading = stalled.readIndex('set-1', controller.signal);

  await waitFor(() => {
    expect(ctx.registry.probeStalled()).toBe(true);
  });

  const pid = ctx.registry.readPid();

  controller.abort();

  await expect(reading).rejects.toThrow('oci-fetch index-get exited');

  await waitFor(() => {
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

test('it ends the oci-fetch process of a blob that stalls mid-stream when the operation aborts', async () => {
  const ctx = setupTest();

  const controller = new AbortController();

  const stalled = ctx.registry.createRepository({ command: 'blob-get' });

  const stream = await stalled.openBlob(ctx.blob, controller.signal);

  const reading = new Response(stream).text();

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

test('it runs oci-fetch through the spawn it is given', async () => {
  const calls: string[][] = [];

  // an oci-fetch that finds nothing and exits 0
  const spawn: SpawnRegistryStandIn = (argv) => {
    calls.push(argv);

    return {
      stdout: new Blob([]).stream(),
      stderr: new Blob([]).stream(),
      exited: Promise.resolve(0),
      kill: () => {},
    };
  };

  const repository = createRegistryRepository({
    spawn,
    repository: 'registry.example/impz/artifacts',
    bin: '/opt/oci-fetch',
  });

  const blob = {
    mediaType: 'application/vnd.impz.part.disk.v1',
    digest: `sha256:${'ab'.repeat(32)}`,
    sizeBytes: 5,
  };

  const found = await repository.hasBlob(blob, new AbortController().signal);

  expect({ found, calls }).toStrictEqual({
    found: true,
    calls: [
      [
        '/opt/oci-fetch',
        'blob-has',
        'registry.example/impz/artifacts',
        blob.digest,
        blob.mediaType,
      ],
    ],
  });
});
