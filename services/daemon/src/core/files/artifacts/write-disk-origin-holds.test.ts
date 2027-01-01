import { expect, test } from 'bun:test';
import { createImage } from '../../../impd/images/create-image';
import { buildMockNewImp } from '../../../test-utils/core/build-mock-new-imp';
import { buildMockNewCheckpoint } from '../../../test-utils/features/build-mock-new-checkpoint';
import { seedAdoptedCheckpoint } from '../../../test-utils/features/seed-adopted-checkpoint';
import { createImp } from '../../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { buildMockNewImage } from '../../../test-utils/services/build-mock-new-image';
import { readArtifactHolders } from '../../../test-utils/vm/read-artifact-holders';
import { writeDiskOriginHolds } from './write-disk-origin-holds';

async function setupTest() {
  const database = await createTestDatabase();
  const image = await createImage(database.db, buildMockNewImage());

  const source = await createImp(
    database.db,
    buildMockNewImp({ name: 'source', imageName: image.name, imageArtifactId: image.id }),
  );

  const fork = await createImp(
    database.db,
    buildMockNewImp({
      name: 'fork',
      slot: 1,
      ip: '10.66.0.6',
      imageName: image.name,
      imageArtifactId: image.id,
    }),
  );

  const checkpoint = await seedAdoptedCheckpoint(
    database.db,
    buildMockNewCheckpoint({ impId: source.id, label: null }),
  );

  return { db: database.db, source, fork, checkpoint };
}

test('it holds the checkpoint for the imp whose disk was cloned from it', async () => {
  const ctx = await setupTest();

  await writeDiskOriginHolds(ctx.db, {
    readDiskOrigins: () =>
      Promise.resolve([{ impId: ctx.fork.id, checkpointId: ctx.checkpoint.id }]),
  });

  const holders = await readArtifactHolders(ctx.db, ctx.checkpoint.id);

  expect(holders).toIncludeSameMembers([`imp:${ctx.fork.id}:disk`, `checkpoints:${ctx.source.id}`]);
});

test('it holds a checkpoint once however often it runs', async () => {
  const ctx = await setupTest();

  const storage = {
    readDiskOrigins: () =>
      Promise.resolve([{ impId: ctx.fork.id, checkpointId: ctx.checkpoint.id }]),
  };

  await writeDiskOriginHolds(ctx.db, storage);
  await writeDiskOriginHolds(ctx.db, storage);

  const holders = await readArtifactHolders(ctx.db, ctx.checkpoint.id);

  expect(holders).toHaveLength(2);
});

test('it holds nothing for a checkpoint that is gone', async () => {
  const ctx = await setupTest();

  await writeDiskOriginHolds(ctx.db, {
    readDiskOrigins: () => Promise.resolve([{ impId: ctx.fork.id, checkpointId: 'cp-gone' }]),
  });

  const holders = await readArtifactHolders(ctx.db, ctx.checkpoint.id);

  expect(holders).toStrictEqual([`checkpoints:${ctx.source.id}`]);
});

test('it holds nothing for an imp that is gone', async () => {
  const ctx = await setupTest();

  await writeDiskOriginHolds(ctx.db, {
    readDiskOrigins: () =>
      Promise.resolve([{ impId: 'imp-gone', checkpointId: ctx.checkpoint.id }]),
  });

  const holders = await readArtifactHolders(ctx.db, ctx.checkpoint.id);

  expect(holders).toStrictEqual([`checkpoints:${ctx.source.id}`]);
});
