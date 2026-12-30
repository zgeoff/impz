import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { buildMockCheckpointRecord } from '../../test-utils/imp-ops/build-mock-checkpoint-record';
import { buildMockNewCheckpoint } from '../../test-utils/imp-ops/build-mock-new-checkpoint';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import {
  adoptCheckpoint,
  listCheckpoints,
  listKeptCheckpoints,
  parseCheckpointMeta,
  readCheckpoint,
  readCheckpointDetails,
  removeCheckpointPins,
  toApiCheckpoint,
} from './checkpoint-record';
import { createImage } from './create-image';
import { createImp, removeImp } from './list-imps';
import { writeArtifactHold } from './write-artifact-hold';

async function setupTest() {
  const clock = createFakeClock();

  const database = await createTestDatabase(clock.now);

  return { ...database, clock };
}

test('#readCheckpointDetails reports a labelled pin on a live checkpoint', async () => {
  const ctx = await setupTest();
  const checkpoint = await adoptCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: 'ash' }));

  await ctx.db
    .transaction()
    .execute((trx) =>
      writeArtifactHold(trx, checkpoint.id, { holder: 'pin:owner', label: 'reserved' }),
    );

  const details = await readCheckpointDetails(ctx.db, [checkpoint]);

  expect(details).toStrictEqual([{ checkpoint, isPinned: true, digest: null }]);
});

test('#listKeptCheckpoints finds a labelled pin after the imp goes', async () => {
  const ctx = await setupTest();
  const imp = await createImp(ctx.db, buildMockNewImp());

  const checkpoint = await adoptCheckpoint(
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

test('#removeCheckpointPins drops only the named owner’s labelled pin', async () => {
  const ctx = await setupTest();
  const checkpoint = await adoptCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: 'ash' }));

  await ctx.db.transaction().execute(async (trx) => {
    await writeArtifactHold(trx, checkpoint.id, { holder: 'pin:owner', label: 'reserved' });
    await writeArtifactHold(trx, checkpoint.id, { holder: 'pin:other', label: 'reserved' });
  });

  await removeCheckpointPins(ctx.db, checkpoint.id, 'owner');

  const pins = await ctx.db
    .selectFrom('file_holds')
    .select('holder')
    .where('artifact_id', '=', checkpoint.id)
    .where('holder', 'like', 'pin:%')
    .execute();

  expect(pins).toStrictEqual([{ holder: 'pin:other' }]);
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

test('#adoptCheckpoint returns the stored checkpoint, made now on a 32 GiB disk', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const before = new Date();

  const row = buildMockNewCheckpoint({ impId: imp.id });

  const checkpoint = await adoptCheckpoint(ctx.db, row);

  expect(checkpoint).toStrictEqual({
    id: row.id,
    impId: imp.id,
    label: row.label,
    createdAt: expect.toBeBetween(before, new Date()),
    sizeBytes: row.sizeBytes,
    diskBytes: 32 * 1024 ** 3,
    storageKey: `${imp.id}/${row.id}`,
  });
});

test('#adoptCheckpoint keeps the time and disk size it is given', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const row = buildMockNewCheckpoint({
    impId: imp.id,
    diskBytes: 1024 ** 3,
    createdAt: new Date(1_800_000_000_000),
  });

  const checkpoint = await adoptCheckpoint(ctx.db, row);

  expect(checkpoint).toStrictEqual({
    id: row.id,
    impId: imp.id,
    label: row.label,
    createdAt: new Date(1_800_000_000_000),
    sizeBytes: row.sizeBytes,
    diskBytes: 1024 ** 3,
    storageKey: `${imp.id}/${row.id}`,
  });
});

test('#adoptCheckpoint emits one checkpointAdded', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const head = await ctx.db.log.readHead();
  const checkpoint = await adoptCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: imp.id }));
  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([
    {
      ev: 'CheckpointAdded',
      name: imp.name,
      checkpoint,
      imp,
      seq: head + 1,
      at: expect.any(Date),
    },
  ]);
});

test('#adoptCheckpoint rejects a duplicate label on one imp', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await adoptCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: imp.id, label: 'clean' }));

  await expect(
    adoptCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: imp.id, label: 'clean' })),
  ).rejects.toThrowWithMessage(Error, /UNIQUE constraint failed/u);
});

test('#listCheckpoints lists newest first', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  await adoptCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({
      id: 'cp-b',
      impId: imp.id,
      label: 'b',
      createdAt: new Date(1_800_000_000_000),
    }),
  );

  await adoptCheckpoint(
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
    await adoptCheckpoint(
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

  await adoptCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: other.id }));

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

  const checkpoint = await adoptCheckpoint(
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

  const checkpoint = await adoptCheckpoint(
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

  await adoptCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: imp.id, label: 'clean' }));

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

  const checkpoint = await adoptCheckpoint(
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

  const checkpoint = await adoptCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ impId: imp.id, label: 'clean' }),
  );

  await ctx.db
    .insertInto('artifact_holders')
    .values({ artifact_id: checkpoint.id, holder: 'imp:fork' })
    .execute();

  await ctx.db
    .deleteFrom('artifact_holders')
    .where('artifact_id', '=', checkpoint.id)
    .where('holder', '=', `imp:${imp.id}`)
    .execute();

  await ctx.db.deleteFrom('artifact_tags').where('artifact_id', '=', checkpoint.id).execute();

  const listed = await listCheckpoints(ctx.db, imp.id);
  const found = await readCheckpoint(ctx.db, imp.id, checkpoint.id);

  expect({ listed, found }).toStrictEqual({ listed: [], found: undefined });
});

test('#toApiCheckpoint gives the label, the size and the disk in whole MiB', () => {
  const checkpoint = buildMockCheckpointRecord({
    id: 'cp-1',
    label: 'clean',
    createdAt: new Date(1_800_000_000_000),
    sizeBytes: 10,
    diskBytes: 1_048_577,
  });

  expect(toApiCheckpoint(checkpoint)).toStrictEqual({
    id: 'cp-1',
    createdAt: new Date(1_800_000_000_000),
    diskMib: 2,
    label: 'clean',
    sizeBytes: 10,
  });
});

test('#toApiCheckpoint leaves out a missing label and size', () => {
  const checkpoint = buildMockCheckpointRecord({
    id: 'cp-1',
    label: null,
    createdAt: new Date(1_800_000_000_000),
    sizeBytes: null,
    diskBytes: 1_048_576,
  });

  expect(toApiCheckpoint(checkpoint)).toStrictEqual({
    id: 'cp-1',
    createdAt: new Date(1_800_000_000_000),
    diskMib: 1,
  });
});

test('#adoptCheckpoint gives the label as a tag in the imp’s scope and the imp as the holder', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const checkpoint = await adoptCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-6', impId: imp.id, label: 'clean' }),
  );

  const tags = await ctx.db
    .selectFrom('artifact_tags')
    .select(['scope', 'name'])
    .where('artifact_id', '=', checkpoint.id)
    .execute();

  const holders = await ctx.db
    .selectFrom('artifact_holders')
    .select('holder')
    .where('artifact_id', '=', checkpoint.id)
    .execute();

  expect(tags).toStrictEqual([{ scope: `imp:${imp.id}`, name: 'clean' }]);
  expect(holders).toStrictEqual([{ holder: `imp:${imp.id}` }]);
});

test('#adoptCheckpoint gives an unlabeled checkpoint no tag', async () => {
  const ctx = await createTestDatabase();
  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const checkpoint = await adoptCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-7', impId: imp.id, label: null }),
  );

  const tags = await ctx.db
    .selectFrom('artifact_tags')
    .select('name')
    .where('artifact_id', '=', checkpoint.id)
    .execute();

  expect(tags).toStrictEqual([]);
});

test('#adoptCheckpoint stamps the time of the database clock when it is given none', async () => {
  const ctx = await setupTest();

  ctx.clock.advance(1_700_000_000_000);

  const image = await createImage(ctx.db, buildMockNewImage());

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  const checkpoint = await adoptCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: imp.id }));

  expect(checkpoint.createdAt).toStrictEqual(new Date(1_700_000_000_000));
});
