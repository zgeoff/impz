import { expect, onTestFinished, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seedLegacyImageFiles } from './seed-legacy-image-files';

async function setupTest() {
  const dataDir = await mkdtemp(join(tmpdir(), 'impd-seed-legacy-image-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  return { dataDir };
}

test('it writes the files in a folder named for the digest', async () => {
  const ctx = await setupTest();

  seedLegacyImageFiles(ctx.dataDir, 'sha256:abc', { 'rootfs.ext4': 'disk', 'config.json': '{}' });

  expect(readFileSync(join(ctx.dataDir, 'images', 'abc', 'rootfs.ext4'), 'utf8')).toBe('disk');
  expect(readFileSync(join(ctx.dataDir, 'images', 'abc', 'config.json'), 'utf8')).toBe('{}');
});

test('it writes a root filesystem when no files are given', async () => {
  const ctx = await setupTest();

  seedLegacyImageFiles(ctx.dataDir, 'sha256:abc');

  expect(readFileSync(join(ctx.dataDir, 'images', 'abc', 'rootfs.ext4'), 'utf8')).toBe('rootfs');
});
