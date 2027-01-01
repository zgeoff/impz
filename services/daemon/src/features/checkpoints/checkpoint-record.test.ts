import { expect, test } from 'bun:test';
import { createImp } from '../../platform/db/list-imps';
import { createImage } from '../../services/images/storage/create-image';
import { buildMockNewCheckpoint } from '../../test-utils/imp-ops/build-mock-new-checkpoint';
import { seedAdoptedCheckpoint } from '../../test-utils/imp-ops/seed-adopted-checkpoint';
import { seedCheckpointPin } from '../../test-utils/imp-ops/seed-checkpoint-pin';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedCheckpointForkHeld } from '../../test-utils/platform/seed-checkpoint-fork-held';
import {
  listCheckpointFiles,
  listCheckpoints,
  listGoneImpIDs,
  listKeptCheckpoints,
  parseCheckpointMeta,
  readCheckpoint,
  readCheckpointDetails,
} from './checkpoint-record';

test('#readCheckpointDetails marks the pinned checkpoints', async () => {
  const ctx = await createTestDatabase();

  const pinned = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-pinned', impId: 'ash', label: 'one' }),
  );

  const loose = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-loose', impId: 'ash', label: 'two' }),
  );

  const details = await readCheckpointDetails(ctx.db, [pinned, loose], new Set(['cp-pinned']));

  expect(details).toStrictEqual([
    { checkpoint: pinned, isPinned: true, digest: null },
    { checkpoint: loose, isPinned: false, digest: null },
  ]);
});

test('#listKeptCheckpoints leaves out a pinned checkpoint that its imp still has', async () => {
  const ctx = await createTestDatabase();

  const kept = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-kept', impId: 'gone', label: null }),
  );

  await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-held', impId: 'ash', label: null }),
  );

  await seedCheckpointForkHeld(ctx, { checkpointId: kept.id, impId: 'gone', forkId: 'fork' });

  const listed = await listKeptCheckpoints(ctx.db, ['cp-kept', 'cp-held']);

  expect(listed).toStrictEqual([{ checkpoint: kept, isPinned: true, digest: null }]);
});

test('#listCheckpointFiles lists what an imp or a pin keeps, and not what only a fork holds', async () => {
  const ctx = await createTestDatabase();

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

  const files = await listCheckpointFiles(ctx.db);

  expect(files).toStrictEqual([
    { id: held.id, storageKey: held.storageKey },
    { id: pinned.id, storageKey: pinned.storageKey },
  ]);
});

test('#listGoneImpIDs names the imps without a row that still hold checkpoints', async () => {
  const ctx = await createTestDatabase();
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

  const gone = await listGoneImpIDs(ctx.db);

  expect(gone).toStrictEqual(['gone']);
});

test.each([
  { origin: '01945678-1111-7000-8000-abcdef123456' },
  { wasPending: false },
  { origin: null, wasPending: false },
  { origin: 'an-imp-name', wasPending: false },
  { origin: '01945678-1111-7000-8000-abcdef123456', wasPending: 0 },
  { origin: '01945678-1111-7000-8000-abcdef123456', wasPending: 'false' },
  { origin: '01945678-1111-7000-8000-abcdef123456', wasPending: false, needsNewIdentity: true },
])('#parseCheckpointMeta leaves identity unknown for %p', (identity) => {
  const json = JSON.stringify({ diskBytes: 16_384, identity });
  const meta = parseCheckpointMeta(json);

  expect(meta).toStrictEqual({ diskBytes: 16_384 });
});

test('#listCheckpoints lists newest first', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({
      id: 'cp-b',
      impId: imp.id,
      label: 'b',
      createdAt: new Date(1_800_000_000_000),
    }),
  );

  await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({
      id: 'cp-a',
      impId: imp.id,
      label: 'a',
      createdAt: new Date(1_800_000_060_000),
    }),
  );

  const checkpoints = await listCheckpoints(ctx.db, imp.id);

  expect(checkpoints.map((checkpoint) => checkpoint.id)).toStrictEqual(['cp-a', 'cp-b']);
});

test('#listCheckpoints puts the larger id first when two were made at once', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  for (const id of ['cp-1', 'cp-2']) {
    await seedAdoptedCheckpoint(
      ctx.db,
      buildMockNewCheckpoint({
        id,
        impId: imp.id,
        label: id,
        createdAt: new Date(1_800_000_000_000),
      }),
    );
  }

  const checkpoints = await listCheckpoints(ctx.db, imp.id);

  expect(checkpoints.map((checkpoint) => checkpoint.id)).toStrictEqual(['cp-2', 'cp-1']);
});

test('#listCheckpoints leaves out another imp’s checkpoints', async () => {
  const ctx = await createTestDatabase();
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

  const checkpoints = await listCheckpoints(ctx.db, dev.id);

  expect(checkpoints).toStrictEqual([]);
});

test('#readCheckpoint finds a checkpoint by id', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const checkpoint = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-3', impId: imp.id }),
  );

  const found = await readCheckpoint(ctx.db, imp.id, 'cp-3');

  expect(found).toStrictEqual(checkpoint);
});

test('#readCheckpoint finds a checkpoint by label', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const checkpoint = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ impId: imp.id, label: 'clean' }),
  );

  const found = await readCheckpoint(ctx.db, imp.id, 'clean');

  expect(found).toStrictEqual(checkpoint);
});

test('#readCheckpoint finds nothing for a label no checkpoint has', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await seedAdoptedCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: imp.id, label: 'clean' }));

  const found = await readCheckpoint(ctx.db, imp.id, 'dirty');

  expect(found).toBeUndefined();
});

test('#listCheckpoints and #readCheckpoint leave out a deleted checkpoint that a fork still holds', async () => {
  const ctx = await createTestDatabase();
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

  const listed = await listCheckpoints(ctx.db, imp.id);
  const found = await readCheckpoint(ctx.db, imp.id, checkpoint.id);

  expect({ listed, found }).toStrictEqual({ listed: [], found: undefined });
});
