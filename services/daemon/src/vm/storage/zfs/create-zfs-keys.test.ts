import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStubZfs } from '../../../test-utils/vm/build-stub-zfs';
import { createZfsKeys } from './create-zfs-keys';
import { createZfsCommands } from './zfs-commands';

async function setupTest() {
  const dataDir = mkdtempSync(join(tmpdir(), 'impd-zfs-keys-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const fake = buildStubZfs({ root: 'tank/imp', rootDir: dataDir });
  const zfs = createZfsCommands(fake.run);

  await zfs.create('tank/imp/images');
  await zfs.create('tank/imp/artifacts');
  await zfs.create('tank/imp/disks');
  await zfs.create('tank/imp/disks/a');

  const keys = createZfsKeys({
    zfs,
    dataDir,
    datasets: { images: 'tank/imp/images', artifacts: 'tank/imp/artifacts' },
    listAll: () => zfs.list('tank/imp'),
    resolveSnapshotDir: (impId) => `${dataDir}/mem/${impId}`,
  });

  return { dataDir, fake, zfs, keys };
}

test('#buildArtifactName names the dataset of a new artifact under the artifacts dataset', async () => {
  const ctx = await setupTest();

  expect(ctx.keys.buildArtifactName('img-one')).toBe('tank/imp/artifacts/img-one');
});

test('#buildArtifactName refuses the key of a migrated image', async () => {
  const ctx = await setupTest();

  expect(() => ctx.keys.buildArtifactName('sha256:abc')).toThrow(/not the key of a new artifact/u);
});

test('#buildArtifactName refuses the key of a migrated checkpoint', async () => {
  const ctx = await setupTest();

  expect(() => ctx.keys.buildArtifactName('a/cp-one')).toThrow(/not the key of a new artifact/u);
});

test('#resolveKeyDirectory puts a new artifact in the artifacts folder', async () => {
  const ctx = await setupTest();

  expect(ctx.keys.resolveKeyDirectory('img-one')).toBe(join(ctx.dataDir, 'artifacts', 'img-one'));
});

test('#resolveKeyDirectory puts a migrated image in the folder of its digest', async () => {
  const ctx = await setupTest();

  expect(ctx.keys.resolveKeyDirectory('sha256:abc')).toBe(join(ctx.dataDir, 'images', 'abc'));
});

test('#resolveKeyDirectory refuses a migrated checkpoint, which is a snapshot', async () => {
  const ctx = await setupTest();

  expect(() => ctx.keys.resolveKeyDirectory('a/cp-one')).toThrow(/is a snapshot/u);
});

test('#readOrigin takes the base snapshot of a new artifact when it has none', async () => {
  const ctx = await setupTest();

  await ctx.zfs.create('tank/imp/artifacts/img-one');

  const origin = await ctx.keys.readOrigin('img-one');

  expect(origin).toBe('tank/imp/artifacts/img-one@base');
  expect(ctx.fake.listSnapshots()).toStrictEqual(['tank/imp/artifacts/img-one@base']);
});

test('#readOrigin takes a base snapshot of its own when the one it finds is marked to go', async () => {
  const ctx = await setupTest();

  await ctx.zfs.create('tank/imp/artifacts/tpl-one');
  await ctx.zfs.snapshot('tank/imp/artifacts/tpl-one@base');
  await ctx.zfs.clone('tank/imp/artifacts/tpl-one@base', 'tank/imp/disks/b');
  await ctx.zfs.destroyDeferred('tank/imp/artifacts/tpl-one@base');

  const origin = await ctx.keys.readOrigin('tpl-one');

  expect(origin).toBe('tank/imp/artifacts/tpl-one@base');
  expect(ctx.fake.isDeferred('tank/imp/artifacts/tpl-one@base')).toBeFalse();
  expect(ctx.fake.readOrigin('tank/imp/disks/b')).toMatch(/\/tpl-one@base-.+$/v);
});

test('#readOrigin takes the base snapshot of a migrated image from its dataset', async () => {
  const ctx = await setupTest();

  await ctx.zfs.create('tank/imp/images/abc');

  const origin = await ctx.keys.readOrigin('sha256:abc');

  expect(origin).toBe('tank/imp/images/abc@base');
});

test('#readOrigin finds the snapshot of a migrated checkpoint wherever it is', async () => {
  const ctx = await setupTest();

  await ctx.zfs.snapshot('tank/imp/disks/a@cp-one');

  const origin = await ctx.keys.readOrigin('a/cp-one');

  expect(origin).toBe('tank/imp/disks/a@cp-one');
});

test('#readOrigin refuses a migrated checkpoint that no snapshot holds', async () => {
  const ctx = await setupTest();

  await expect(ctx.keys.readOrigin('a/cp-none')).rejects.toThrow(
    /expected one snapshot named cp-none/u,
  );
});

test('#ensureBases takes a base snapshot of each artifact and leaves a migrated checkpoint alone', async () => {
  const ctx = await setupTest();

  await ctx.zfs.create('tank/imp/artifacts/img-one');
  await ctx.zfs.create('tank/imp/images/abc');
  await ctx.zfs.snapshot('tank/imp/disks/a@cp-one');
  await ctx.keys.ensureBases(['img-one', 'sha256:abc', 'a/cp-one']);

  expect(ctx.fake.listSnapshots()).toStrictEqual([
    'tank/imp/artifacts/img-one@base',
    'tank/imp/disks/a@cp-one',
    'tank/imp/images/abc@base',
  ]);
});

test('#resolveSnapshot answers from a listing without taking a snapshot', async () => {
  const ctx = await setupTest();

  await ctx.zfs.snapshot('tank/imp/disks/a@cp-one');

  const entries = await ctx.zfs.list('tank/imp');

  expect(ctx.keys.resolveSnapshot(entries, 'a/cp-one')).toBe('tank/imp/disks/a@cp-one');
  expect(ctx.keys.resolveSnapshot(entries, 'img-one')).toBe('tank/imp/artifacts/img-one@base');
});

test('#resolveKeyDirectory puts the sleep memory and a sleep stage in the imp snapshot folder', async () => {
  const ctx = await setupTest();

  expect({
    sleep: ctx.keys.resolveKeyDirectory('imp-a/sleep'),
    stage: ctx.keys.resolveKeyDirectory('imp-a/new-0193'),
  }).toStrictEqual({
    sleep: `${ctx.dataDir}/mem/imp-a`,
    stage: `${ctx.dataDir}/mem/imp-a/new-0193`,
  });
});
