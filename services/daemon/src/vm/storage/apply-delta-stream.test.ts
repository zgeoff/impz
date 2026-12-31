import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { applyDeltaStream } from './apply-delta-stream';
import { DiskDeltaError } from './disk-delta-error';
import { streamDiskDelta } from './stream-disk-delta';

function setupTest() {
  const directory = mkdtempSync('/var/tmp/impd-apply-delta-test-');

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const target = join(directory, 'target');

  return {
    target,

    // the delta of a disk from an empty one, cut into chunks of the size given
    readChunks: async (disk: Buffer, chunkBytes: number) => {
      const path = join(directory, 'disk');

      writeFileSync(path, disk);

      const records = await Array.fromAsync(streamDiskDelta(null, path));

      const delta = Buffer.concat(records);
      const count = Math.ceil(delta.byteLength / chunkBytes);

      return Array.from({ length: count }, (_, index) =>
        delta.subarray(index * chunkBytes, (index + 1) * chunkBytes),
      );
    },
  };
}

test('it writes a disk that is not there yet, from chunks that cut its records anywhere', async () => {
  const ctx = setupTest();
  const disk = Buffer.alloc(1024 ** 2);

  disk.fill(3, 32_768, 65_536);

  const chunks = await ctx.readChunks(disk, 1000);

  await applyDeltaStream({
    delta: Readable.from(chunks),
    target: ctx.target,
    diskBytes: disk.byteLength,
  });

  expect(readFileSync(ctx.target)).toStrictEqual(disk);
});

test('it leaves a disk that ends inside a page at its own length', async () => {
  const ctx = setupTest();
  const disk = Buffer.alloc(10_000, 7);

  const chunks = await ctx.readChunks(disk, 4096);

  await applyDeltaStream({
    delta: Readable.from(chunks),
    target: ctx.target,
    diskBytes: disk.byteLength,
  });

  expect(readFileSync(ctx.target)).toStrictEqual(disk);
});

test('it refuses a delta that ends inside a record', async () => {
  const ctx = setupTest();

  const chunks = await ctx.readChunks(Buffer.alloc(65_536, 7), 4096);

  const applying = applyDeltaStream({
    delta: Readable.from(chunks.slice(0, 2)),
    target: ctx.target,
    diskBytes: 65_536,
  });

  await expect(applying).rejects.toThrow(DiskDeltaError);
});

test('it ends the stream when it refuses a record', async () => {
  const ctx = setupTest();
  const junk = Readable.from([Buffer.alloc(13, 0xff), Buffer.alloc(13, 0xff)]);
  const applying = applyDeltaStream({ delta: junk, target: ctx.target, diskBytes: 65_536 });

  await expect(applying).rejects.toThrow(DiskDeltaError);

  expect(junk.destroyed).toBeTrue();
});
