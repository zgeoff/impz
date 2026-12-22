import { expect, onTestFinished, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { readHostGuestArch } from '../../platform/arch/read-host-guest-arch';
import { listImages, readImageByName } from '../../platform/db/create-image';
import { createImageFromFile } from './create-image-from-file';
import type { ImportedImage } from './create-image-from-file';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack);

  const rootfsPath = join(harness.dataDir, 'received', 'rootfs.ext4');
  const configPath = join(harness.dataDir, 'received', 'config.json');

  await Bun.write(rootfsPath, 'rootfs');
  await Bun.write(configPath, '{"Env":["A=1"]}');

  const imported: ImportedImage = {
    name: 'web',
    ref: 'imp/web:latest',
    digest: `sha256:${'a'.repeat(64)}`,
    receivedDigest: null,
    source: 'oci',
    sourceImp: null,
    arch: readHostGuestArch(),
    rootfsPath,
    configPath,
  };

  return {
    harness,
    imported,
    importImage: (overrides: Partial<ImportedImage> = {}) =>
      createImageFromFile(
        { db: harness.db, artifacts: harness.artifacts, now: () => 1000 },
        { ...imported, ...overrides },
      ),
  };
}

test('it makes an artifact of the image files, under the digest the sender knew', async () => {
  const ctx = await setupTest();
  const name = await ctx.importImage();
  const row = await readImageByName(ctx.harness.db, 'web');

  invariant(row);

  const rootfs = await ctx.harness.storage.openPart(row.storageKey, 'disk');

  expect(name).toBe('web');
  expect(row.digest).toBe(ctx.imported.digest);
  expect(readFileSync(rootfs, 'utf8')).toBe('rootfs');
});

test('it keeps the config beside the disk of the artifact', async () => {
  const ctx = await setupTest();

  await ctx.importImage();

  const row = await readImageByName(ctx.harness.db, 'web');

  invariant(row);

  const rootfs = await ctx.harness.storage.openPart(row.storageKey, 'disk');

  expect(readFileSync(join(rootfs, '..', 'config.json'), 'utf8')).toBe('{"Env":["A=1"]}');
});

test('it records the digest the sender knew when it differs from the digest the artifact keeps', async () => {
  const ctx = await setupTest();

  await ctx.importImage({ receivedDigest: 'sha256:sender' });

  const row = await readImageByName(ctx.harness.db, 'web');

  expect(row?.receivedDigest).toBe('sha256:sender');
});

test('it adds the name to the artifact the host has under the digest', async () => {
  const ctx = await setupTest();

  await ctx.importImage();
  await ctx.importImage({ name: 'web-copy' });

  const images = await listImages(ctx.harness.db);

  expect(new Set(images.map((image) => image.id)).size).toBe(1);
  expect(images.map((image) => image.name).toSorted()).toStrictEqual(['web', 'web-copy']);
});

test('it imports under the digest-suffixed name when an alias holds the name', async () => {
  const ctx = await setupTest();

  await ctx.harness.createTestImage('base-1');
  await ctx.harness.images.updateImageAlias('web', 'base-1');

  const name = await ctx.importImage();

  expect(name).toBe('web-aaaaaaaa');
});

test('it refuses an image of another architecture than the host boots and writes no row', async () => {
  const ctx = await setupTest();

  const host = readHostGuestArch();
  const other = host === 'x86_64' ? 'arm64' : 'x86_64';
  const importing = ctx.importImage({ arch: other });

  await expect(importing).rejects.toThrowWithMessage(
    Error,
    `image web is for ${other}, and this host boots ${host} guests`,
  );

  const row = await readImageByName(ctx.harness.db, 'web');

  expect(row).toBeUndefined();
});
