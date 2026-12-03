import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStubZfs } from './build-stub-zfs';
import { seedLegacyZfsImage } from './seed-legacy-zfs-image';

async function setupTest() {
  const dataDir = mkdtempSync(join(tmpdir(), 'impd-seed-zfs-image-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const fake = buildStubZfs({ root: 'tank/imp', rootDir: dataDir });

  await fake.run(['zfs', 'create', 'tank/imp/images']);

  return { dataDir, fake, host: { run: fake.run, dataDir, root: 'tank/imp' } };
}

test('it makes a dataset and its base snapshot named for the digest', async () => {
  const ctx = await setupTest();

  await seedLegacyZfsImage(ctx.host, 'sha256:abc', () => Promise.resolve());

  expect(ctx.fake.listDatasets()).toContain('tank/imp/images/abc');
  expect(ctx.fake.listSnapshots()).toStrictEqual(['tank/imp/images/abc@base']);
});

test('it mounts the dataset where the files are written', async () => {
  const ctx = await setupTest();

  await seedLegacyZfsImage(ctx.host, 'sha256:abc', async (directory) => {
    await Bun.write(join(directory, 'rootfs.ext4'), 'rootfs');
  });

  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'images', 'abc'))).toBe('tank/imp/images/abc');
  expect(readFileSync(join(ctx.dataDir, 'images', 'abc', 'rootfs.ext4'), 'utf8')).toBe('rootfs');
});
