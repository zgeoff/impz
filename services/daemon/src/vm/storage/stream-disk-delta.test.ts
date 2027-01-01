import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { applyDeltaStream } from './apply-delta-stream';
import { streamDiskDelta } from './stream-disk-delta';

// under /var/tmp, which sits on disk, so a file has the holes that a disk on a host has
function setupTest() {
  const directory = mkdtempSync('/var/tmp/impd-stream-delta-test-');

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  const path = (name: string) => join(directory, name);

  return {
    path,
    readDelta: async (base: string | null, current: string) => {
      const from = base === null ? null : path(base);

      const chunks = await Array.fromAsync(streamDiskDelta(from, path(current)));

      return Buffer.concat(chunks);
    },
  };
}

test('it gives the same bytes for the same disk, whatever holes the file has', async () => {
  const ctx = setupTest();
  const disk = Buffer.alloc(3 * 1024 ** 2);

  disk.fill(5, 2 * 1024 ** 2, 2 * 1024 ** 2 + 4096);

  writeFileSync(ctx.path('full'), disk);
  writeFileSync(ctx.path('sparse'), '');
  truncateSync(ctx.path('sparse'), disk.byteLength);

  const sparse = await open(ctx.path('sparse'), 'r+');

  await sparse.write(disk, 2 * 1024 ** 2, 4096, 2 * 1024 ** 2);
  await sparse.close();

  const fromFull = await ctx.readDelta(null, 'full');
  const fromSparse = await ctx.readDelta(null, 'sparse');

  expect(fromSparse).toStrictEqual(fromFull);
});

test('it gives no bytes between two disks that are the same', async () => {
  const ctx = setupTest();

  writeFileSync(ctx.path('base'), Buffer.alloc(1024 ** 2, 4));
  writeFileSync(ctx.path('current'), Buffer.alloc(1024 ** 2, 4));

  const delta = await ctx.readDelta('base', 'current');

  expect(delta.byteLength).toBe(0);
});

test('it rebuilds the disk on a copy of its base, block after block', async () => {
  const ctx = setupTest();
  const base = Buffer.alloc(3 * 1024 ** 2, 1);
  const current = Buffer.from(base);

  current.fill(0, 0, 1024 ** 2);
  current.fill(9, 2 * 1024 ** 2, 2 * 1024 ** 2 + 16_384);

  writeFileSync(ctx.path('base'), base);
  writeFileSync(ctx.path('current'), current);
  writeFileSync(ctx.path('target'), base);

  await applyDeltaStream({
    delta: streamDiskDelta(ctx.path('base'), ctx.path('current')),
    target: ctx.path('target'),
    diskBytes: current.byteLength,
  });

  expect(readFileSync(ctx.path('target'))).toStrictEqual(current);
});
