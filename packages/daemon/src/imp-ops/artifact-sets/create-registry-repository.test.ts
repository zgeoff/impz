import { expect, onTestFinished, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRegistryRepository } from './create-registry-repository';
import type { OciIndex } from './types';

function setupTest() {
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
    env: { STUB_STORE: directory },
  });

  return {
    repository,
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

  const before = await ctx.repository.hasBlob(ctx.blob);

  await ctx.repository.putBlob(ctx.blob, ctx.toStream('bytes'));

  const after = await ctx.repository.hasBlob(ctx.blob);
  const body = await ctx.repository.openBlob(ctx.blob);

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

  const stream = await ctx.repository.openBlob(ctx.blob);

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

  const before = await ctx.repository.readIndex('move/ticket-1');

  await ctx.repository.putIndex('move/ticket-1', index);

  const after = await ctx.repository.readIndex('move/ticket-1');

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

  await ctx.repository.putIndex(name, index);

  expect(ctx.readCalls()).toStrictEqual([`index-put registry.example/impz/artifacts ${tag}`]);
});

test('it refuses an index name that cannot be a tag', async () => {
  const ctx = setupTest();

  const writing = ctx.repository.putIndex('-set', {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.index.v1+json',
    manifests: [],
    annotations: {},
  });

  await expect(writing).rejects.toThrow('cannot name a registry tag');
});
