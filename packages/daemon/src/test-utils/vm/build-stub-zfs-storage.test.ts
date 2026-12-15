import { expect, onTestFinished, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStubZfsStorage } from './build-stub-zfs-storage';

async function setupTest() {
  const dataDir = await mkdtemp(join(tmpdir(), 'stub-zfs-storage-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  return { dataDir };
}

test('it refuses to hand back a pool before the storage is made', () => {
  expect(() => buildStubZfsStorage('tank/imp').readPool()).toThrowWithMessage(
    Error,
    'no pool: the storage was never made',
  );
});

test('it makes the storage again on the same pool, as an impd that restarts finds its datasets', async () => {
  const ctx = await setupTest();

  const zfs = buildStubZfsStorage('tank/imp');
  const first = zfs.createStorage(ctx.dataDir);

  await first.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const pool = zfs.readPool();

  zfs.createStorage(ctx.dataDir);

  expect(zfs.readPool()).toBe(pool);
});

test('it makes the storage on a pool under the root it was given', async () => {
  const ctx = await setupTest();

  const zfs = buildStubZfsStorage('tank/imp');
  const storage = zfs.createStorage(ctx.dataDir);

  await storage.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(storage.kind).toBe('zfs');
  expect(zfs.readPool().listDatasets()).toContain('tank/imp');
});

test('it starts on a kernel module with the zfs_uiomove fix by default', async () => {
  const ctx = await setupTest();

  const storage = buildStubZfsStorage('tank/imp').createStorage(ctx.dataDir);

  await storage.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(storage.readWarnings()).toStrictEqual([]);
});

test('it refuses the kernel module version it was given when that has the zfs_uiomove bug', async () => {
  const ctx = await setupTest();

  const storage = buildStubZfsStorage('tank/imp', {
    moduleVersion: '2.2.2-0ubuntu9',
  }).createStorage(ctx.dataDir);

  const failed = await storage
    .start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    })
    .catch((error: unknown) => error);

  expect(String(failed)).toInclude('module 2.2.2-0ubuntu9 ');
});

test('it starts on a kernel module with the zfs_uiomove bug when the bug is allowed', async () => {
  const ctx = await setupTest();

  const storage = buildStubZfsStorage('tank/imp', {
    moduleVersion: '2.2.2-0ubuntu9',
    isUiomoveBugAllowed: true,
  }).createStorage(ctx.dataDir);

  await storage.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(storage.readWarnings()).toStrictEqual([expect.toInclude('module 2.2.2-0ubuntu9 ')]);
});

test('it carries the disk file of an image into the clone that an imp disk takes from it', async () => {
  const ctx = await setupTest();

  const zfs = buildStubZfsStorage('tank/imp');
  const storage = zfs.createStorage(ctx.dataDir);

  await storage.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await storage.writeArtifactTree('img-ubuntu', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image disk');

    return Promise.resolve();
  });

  await storage.createImpDisk('8d3c3b1e-4c1a-4b8e-9f00-000000000001', {
    kind: 'artifact',
    key: 'img-ubuntu',
  });

  expect(
    readFileSync(storage.resolveImpPaths('8d3c3b1e-4c1a-4b8e-9f00-000000000001').disk, 'utf8'),
  ).toBe('image disk');
});

test('it carries an imp disk file into the artifact that captures it', async () => {
  const ctx = await setupTest();

  const zfs = buildStubZfsStorage('tank/imp');
  const storage = zfs.createStorage(ctx.dataDir);

  await storage.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await storage.createImpDisk('8d3c3b1e-4c1a-4b8e-9f00-000000000001', { kind: 'empty' });

  writeFileSync(
    storage.resolveImpPaths('8d3c3b1e-4c1a-4b8e-9f00-000000000001').disk,
    'the captured disk',
  );

  await storage.captureArtifactDisk('md-captured', '8d3c3b1e-4c1a-4b8e-9f00-000000000001');

  const part = await storage.openPart('md-captured', 'disk');

  expect(readFileSync(part, 'utf8')).toBe('the captured disk');
});

test('it keeps the file the backend writes for an empty disk', async () => {
  const ctx = await setupTest();

  const zfs = buildStubZfsStorage('tank/imp');
  const storage = zfs.createStorage(ctx.dataDir);

  await storage.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await storage.createImpDisk('8d3c3b1e-4c1a-4b8e-9f00-000000000001', { kind: 'empty' });

  expect(
    readFileSync(storage.resolveImpPaths('8d3c3b1e-4c1a-4b8e-9f00-000000000001').disk, 'utf8'),
  ).toBe('');
});
