import { expect, test } from 'bun:test';
import {
  buildCheckpointStore,
  buildCopiedCheckpointStore,
} from '../../impd/build-checkpoint-store';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewCheckpoint } from '../../test-utils/imp-ops/build-mock-new-checkpoint';
import { seedAdoptedCheckpoint } from '../../test-utils/imp-ops/seed-adopted-checkpoint';
import { seedCheckpointPin } from '../../test-utils/imp-ops/seed-checkpoint-pin';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createImp } from '../../test-utils/platform/create-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedCheckpointForkHeld } from '../../test-utils/platform/seed-checkpoint-fork-held';
import { checkpointCopies } from './checkpoint-copies';
import {
  listCheckpointFiles,
  listCheckpoints,
  listGoneImpIDs,
  listKeptCheckpoints,
  readCheckpoint,
  readCheckpointDetails,
} from './checkpoint-record';

async function setupTest() {
  const database = await createTestDatabase();

  return { ...database, store: buildCheckpointStore(database.db) };
}

test('#readCheckpointDetails marks the pinned checkpoints', async () => {
  const ctx = await setupTest();

  const pinned = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-pinned', impId: 'ash', label: 'one' }),
  );

  const loose = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-loose', impId: 'ash', label: 'two' }),
  );

  const details = await readCheckpointDetails(ctx.store, [pinned, loose], new Set(['cp-pinned']));

  expect(details).toStrictEqual([
    { checkpoint: pinned, isPinned: true, digest: null },
    { checkpoint: loose, isPinned: false, digest: null },
  ]);
});

test('#listKeptCheckpoints leaves out a pinned checkpoint that its imp still has', async () => {
  const ctx = await setupTest();

  const kept = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-kept', impId: 'gone', label: null }),
  );

  await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-held', impId: 'ash', label: null }),
  );

  await seedCheckpointForkHeld(ctx, { checkpointId: kept.id, impId: 'gone', forkId: 'fork' });

  const listed = await listKeptCheckpoints(ctx.store, ['cp-kept', 'cp-held']);

  expect(listed).toStrictEqual([{ checkpoint: kept, isPinned: true, digest: null }]);
});

test('#listKeptCheckpoints leaves out a pinned checkpoint that a copy of its imp still has', async () => {
  const ctx = await setupTest();
  const copy = await createImp(ctx.db, buildMockNewImp());

  const shared = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-shared', impId: 'gone', label: null }),
  );

  await withImpTransaction(ctx.db, (trx, atMs) =>
    checkpointCopies.writeCopied(buildCopiedCheckpointStore(trx), copy.id, shared, atMs),
  );

  await seedCheckpointForkHeld(ctx, { checkpointId: shared.id, impId: 'gone', forkId: 'fork' });

  const listed = await listKeptCheckpoints(ctx.store, ['cp-shared']);

  expect(listed).toStrictEqual([]);
});

test('#listCheckpoints lists files that two imps hold for each, under its own label', async () => {
  const ctx = await setupTest();
  const copy = await createImp(ctx.db, buildMockNewImp());

  const shared = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-shared', impId: 'ash', label: 'clean' }),
  );

  await withImpTransaction(ctx.db, (trx, atMs) =>
    checkpointCopies.writeCopied(
      buildCopiedCheckpointStore(trx),
      copy.id,
      { id: shared.id, label: 'other' },
      atMs,
    ),
  );

  await seedCheckpointPin(ctx.db, shared, 'token:ci');

  const own = await listCheckpoints(ctx.store, 'ash');
  const copied = await listCheckpoints(ctx.store, copy.id);

  expect({ own, copied }).toStrictEqual({
    own: [shared],
    copied: [{ ...shared, impId: copy.id, label: 'other' }],
  });
});

test('#listCheckpointFiles lists what an imp or a pin keeps, and not what only a fork holds', async () => {
  const ctx = await setupTest();

  const held = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-held', impId: 'ash', label: null }),
  );

  const pinned = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-pinned', impId: 'elm', label: null }),
  );

  const forked = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-forked', impId: 'oak', label: null }),
  );

  await seedCheckpointPin(ctx.db, pinned, 'token:ci');
  await seedCheckpointForkHeld(ctx, { checkpointId: pinned.id, impId: 'elm', forkId: 'fork' });
  await seedCheckpointForkHeld(ctx, { checkpointId: forked.id, impId: 'oak', forkId: 'fork' });

  const files = await listCheckpointFiles(ctx.store);

  expect(files).toStrictEqual([
    { id: held.id, storageKey: held.storageKey },
    { id: pinned.id, storageKey: pinned.storageKey },
  ]);
});

test('#listGoneImpIDs names the imps without a row that still hold checkpoints', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp());

  await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-1', impId: imp.id, label: null }),
  );

  const left = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-2', impId: 'gone', label: 'one' }),
  );

  await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-3', impId: 'gone', label: null }),
  );

  await seedCheckpointPin(ctx.db, left, 'token:ci');

  const gone = await listGoneImpIDs(ctx.store);

  expect(gone).toStrictEqual(['gone']);
});

test('#listCheckpoints lists newest first', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const older = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({
      id: 'cp-b',
      impId: imp.id,
      label: 'b',
      createdAt: new Date(1_800_000_000_000),
    }),
  );

  const newer = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({
      id: 'cp-a',
      impId: imp.id,
      label: 'a',
      createdAt: new Date(1_800_000_060_000),
    }),
  );

  const checkpoints = await listCheckpoints(ctx.store, imp.id);

  expect(checkpoints).toStrictEqual([newer, older]);
});

test('#listCheckpoints puts the larger id first when two were made at once', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const smaller = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({
      id: 'cp-1',
      impId: imp.id,
      label: 'one',
      createdAt: new Date(1_800_000_000_000),
    }),
  );

  const larger = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({
      id: 'cp-2',
      impId: imp.id,
      label: 'two',
      createdAt: new Date(1_800_000_000_000),
    }),
  );

  const checkpoints = await listCheckpoints(ctx.store, imp.id);

  expect(checkpoints).toStrictEqual([larger, smaller]);
});

test('#listCheckpoints leaves out another imp’s checkpoints', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const dev = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 0 }),
  );

  const other = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id, slot: 1, ip: '10.66.0.3' }),
  );

  await seedAdoptedCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: other.id }));

  const checkpoints = await listCheckpoints(ctx.store, dev.id);

  expect(checkpoints).toStrictEqual([]);
});

test('#readCheckpoint finds a checkpoint by id', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const checkpoint = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-3', impId: imp.id }),
  );

  const found = await readCheckpoint(ctx.store, imp.id, 'cp-3');

  expect(found).toStrictEqual(checkpoint);
});

test('#readCheckpoint finds a checkpoint by label', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const checkpoint = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ impId: imp.id, label: 'clean' }),
  );

  const found = await readCheckpoint(ctx.store, imp.id, 'clean');

  expect(found).toStrictEqual(checkpoint);
});

test('#readCheckpoint finds nothing for a label no checkpoint has', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await seedAdoptedCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: imp.id, label: 'clean' }));

  const found = await readCheckpoint(ctx.store, imp.id, 'dirty');

  expect(found).toBeUndefined();
});

test('#listCheckpoints and #readCheckpoint leave out a deleted checkpoint that a fork still holds', async () => {
  const ctx = await setupTest();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const checkpoint = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ impId: imp.id, label: 'clean' }),
  );

  await seedCheckpointForkHeld(ctx, {
    checkpointId: checkpoint.id,
    impId: imp.id,
    forkId: 'fork',
  });

  const listed = await listCheckpoints(ctx.store, imp.id);
  const found = await readCheckpoint(ctx.store, imp.id, checkpoint.id);

  expect({ listed, found }).toStrictEqual({ listed: [], found: undefined });
});
