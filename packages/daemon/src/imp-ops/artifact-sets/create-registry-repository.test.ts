import { expect, onTestFinished, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { waitFor } from '@zgeoff/testing';
import { createRegistryRepository } from './create-registry-repository';
import type { OciIndex } from './types';

function setupTest(options: { readonly isStalled?: boolean } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'registry-repository-test-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  // a stand-in for oci-fetch that keeps each blob and index in a folder, and exits 3 for one it lacks
  const stub = `#!/bin/sh
store="$STUB_STORE"
echo "$@" >> "$store/calls.log"
command="$1"
shift 2
if [ -n "$STUB_STALL" ]; then
  echo $$ > "$store/pid"
  [ "$command" = blob-get ] && printf part
  exec sleep 30
fi
case "$command" in
  blob-has) [ -f "$store/blob-$1" ] || exit 3 ;;
  blob-put) cat > "$store/blob-$1" ;;
  blob-get) [ -f "$store/blob-$1" ] || exit 3; cat "$store/blob-$1" ;;
  index-put) cat > "$store/index-$1" ;;
  index-get) [ -f "$store/index-$1" ] || exit 3; cat "$store/index-$1" ;;
  *) echo "unknown command $command" >&2; exit 2 ;;
esac
`;

  const bin = join(directory, 'oci-fetch');

  writeFileSync(bin, stub);
  chmodSync(bin, 0o755);

  const repository = createRegistryRepository({
    repository: 'registry.example/impz/artifacts',
    bin,
    env: { STUB_STORE: directory, ...(options.isStalled === true && { STUB_STALL: '1' }) },
  });

  const readPid = (): number => Number(readFileSync(join(directory, 'pid'), 'utf8'));

  return {
    repository,
    signal: new AbortController().signal,
    readPid,
    probePidFile: (): boolean => existsSync(join(directory, 'pid')),
    blob: {
      mediaType: 'application/vnd.impz.part.disk.v1',
      digest: `sha256:${'ab'.repeat(32)}`,
      sizeBytes: 5,
    },
    toStream: (text: string): ReadableStream<Uint8Array> =>
      new Response(text).body ?? new ReadableStream(),
    readCalls: (): string[] =>
      readFileSync(join(directory, 'calls.log'), 'utf8').trim().split('\n'),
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

  expect({ before, after, text, calls: ctx.readCalls() }).toStrictEqual({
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

  await ctx.repository.putIndex('move/ticket-1', index, ctx.signal);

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

  await ctx.repository.putIndex(name, index, ctx.signal);

  expect(ctx.readCalls()).toStrictEqual([`index-put registry.example/impz/artifacts ${tag}`]);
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
  );

  await expect(writing).rejects.toThrow('cannot name a registry tag');
});

test('it ends the oci-fetch process of an index read that stalls when the operation aborts', async () => {
  const ctx = setupTest({ isStalled: true });

  const controller = new AbortController();

  const reading = ctx.repository.readIndex('set-1', controller.signal);

  await waitFor(() => {
    expect(ctx.probePidFile()).toBe(true);
  });

  const pid = ctx.readPid();

  controller.abort();

  await expect(reading).rejects.toThrow('oci-fetch index-get exited');

  await waitFor(() => {
    expect(() => process.kill(pid, 0)).toThrow();
  });
});

test('it ends the oci-fetch process of a blob that stalls mid-stream when the operation aborts', async () => {
  const ctx = setupTest({ isStalled: true });

  const controller = new AbortController();

  const stream = await ctx.repository.openBlob(ctx.blob, controller.signal);

  const reading = new Response(stream).text();

  await waitFor(() => {
    expect(ctx.probePidFile()).toBe(true);
  });

  const pid = ctx.readPid();

  controller.abort();

  await expect(reading).rejects.toThrow('oci-fetch blob-get exited');

  await waitFor(() => {
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
