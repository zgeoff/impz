import { expect, onTestFinished, test } from 'bun:test';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeDiskPart } from './write-disk-part';

async function setupTest() {
  const directory = await mkdtemp(join(tmpdir(), 'impd-write-disk-part-'));

  onTestFinished(() => rm(directory, { recursive: true, force: true }));

  return { directory };
}

test('it writes the bytes of the disk as the root filesystem in the folder', async () => {
  const ctx = await setupTest();

  const disk = join(ctx.directory, 'source.ext4');

  writeFileSync(disk, 'disk bytes');

  await writeDiskPart(disk, ctx.directory);

  expect(readFileSync(join(ctx.directory, 'rootfs.ext4'), 'utf8')).toBe('disk bytes');
});

test('it keeps the length of a disk whose last blocks hold no data', async () => {
  const ctx = await setupTest();

  const disk = join(ctx.directory, 'source.ext4');

  writeFileSync(disk, Buffer.concat([Buffer.from('head'), Buffer.alloc(1_048_576)]));

  await writeDiskPart(disk, ctx.directory);

  expect(statSync(join(ctx.directory, 'rootfs.ext4')).size).toBe(1_048_580);
});

test('it replaces a root filesystem already in the folder', async () => {
  const ctx = await setupTest();

  const disk = join(ctx.directory, 'source.ext4');

  writeFileSync(disk, 'new');
  writeFileSync(join(ctx.directory, 'rootfs.ext4'), 'older and longer');

  await writeDiskPart(disk, ctx.directory);

  expect(readFileSync(join(ctx.directory, 'rootfs.ext4'), 'utf8')).toBe('new');
});
