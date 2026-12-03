import { expect, onTestFinished, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildStubZfs } from './build-stub-zfs';
import { seedLegacyZfsCheckpoint } from './seed-legacy-zfs-checkpoint';

async function setupTest() {
  const dataDir = mkdtempSync(join(tmpdir(), 'impd-seed-zfs-checkpoint-'));

  onTestFinished(() => {
    rmSync(dataDir, { recursive: true, force: true });
  });

  const fake = buildStubZfs({ root: 'tank/imp', rootDir: dataDir });

  await fake.run(['zfs', 'create', 'tank/imp/disks']);
  await fake.run(['zfs', 'create', 'tank/imp/disks/a']);

  return { fake, host: { run: fake.run, root: 'tank/imp' } };
}

test('it snapshots the disk dataset of the imp under the checkpoint id', async () => {
  const ctx = await setupTest();

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');

  expect(ctx.fake.listSnapshots()).toStrictEqual(['tank/imp/disks/a@cp-1']);
});

test('it returns the bytes the snapshot holds', async () => {
  const ctx = await setupTest();
  const written = await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');

  expect(written).toBeNumber();
});
