import { expect, test } from 'bun:test';
import { createImage } from '../../platform/db/create-image';
import { createImp, removeImp } from '../../platform/db/list-imps';
import { writeArtifactHold } from '../../platform/db/write-artifact-hold';
import { buildMockNewCheckpoint } from '../../test-utils/imp-ops/build-mock-new-checkpoint';
import { seedAdoptedCheckpoint } from '../../test-utils/imp-ops/seed-adopted-checkpoint';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedCheckpointForkHeld } from '../../test-utils/platform/seed-checkpoint-fork-held';
import {
  listCheckpoints,
  listKeptCheckpoints,
  parseCheckpointMeta,
  readCheckpoint,
  readCheckpointDetails,
  readPinHolders,
} from './checkpoint-record';

test('#readCheckpointDetails reports a labelled pin on a live checkpoint', async () => {
  const ctx = await createTestDatabase();
  const checkpoint = await seedAdoptedCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: 'ash' }));

  await ctx.db
    .transaction()
    .execute((trx) =>
      writeArtifactHold(trx, checkpoint.id, { holder: 'pin:owner', label: 'reserved' }),
    );

  const details = await readCheckpointDetails(ctx.db, [checkpoint]);

  expect(details).toStrictEqual([{ checkpoint, isPinned: true, digest: null }]);
});

test('#listKeptCheckpoints finds a labelled pin after the imp goes', async () => {
  const ctx = await createTestDatabase();
  const imp = await createImp(ctx.db, buildMockNewImp());

  const checkpoint = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ impId: imp.id, label: null }),
  );

  await ctx.db
    .transaction()
    .execute((trx) =>
      writeArtifactHold(trx, checkpoint.id, { holder: 'pin:owner', label: 'reserved' }),
    );

  await removeImp(ctx.db, imp.id);

  const kept = await listKeptCheckpoints(ctx.db, imp.id);

  expect(kept).toStrictEqual([{ checkpoint, isPinned: true, digest: null }]);
});

test('#readPinHolders finds the pins of the checkpoint, and no hold of its imp or of another', async () => {
  const ctx = await createTestDatabase();
  const checkpoint = await seedAdoptedCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: 'ash' }));

  const other = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-other', impId: 'ash', label: 'other' }),
  );

  await ctx.db.transaction().execute(async (trx) => {
    await writeArtifactHold(trx, checkpoint.id, { holder: 'pin:owner', label: 'reserved' });
    await writeArtifactHold(trx, checkpoint.id, { holder: 'pin:second' });
    await writeArtifactHold(trx, other.id, { holder: 'pin:third' });
  });

  const holders = await readPinHolders(ctx.db, checkpoint.id);

  expect(holders).toIncludeSameMembers(['pin:owner', 'pin:second']);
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

test('#removeImp drops the imp’s holds and labels, so nothing keeps its checkpoints', async () => {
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

  await removeImp(ctx.db, imp.id);

  const holders = await ctx.db
    .selectFrom('artifact_holders')
    .select('holder')
    .where('artifact_id', '=', checkpoint.id)
    .execute();

  const tags = await ctx.db
    .selectFrom('artifact_tags')
    .select('name')
    .where('artifact_id', '=', checkpoint.id)
    .execute();

  expect({ holders, tags }).toStrictEqual({ holders: [], tags: [] });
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
