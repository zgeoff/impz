import { expect, test } from 'bun:test';
import { createFakeClock } from '@zgeoff/testing/clock';
import { createImage } from '../../platform/db/create-image';
import { createImp } from '../../platform/db/list-imps';
import { buildMockNewImage } from '../imps/build-mock-new-image';
import { buildMockNewImp } from '../imps/build-mock-new-imp';
import { createTestDatabase } from '../platform/create-test-database';
import { readLoggedEvents } from '../platform/read-logged-events';
import { buildMockNewCheckpoint } from './build-mock-new-checkpoint';
import { seedAdoptedCheckpoint } from './seed-adopted-checkpoint';

async function setupTest() {
  const clock = createFakeClock({ startMs: 1_700_000_000_000 });

  const database = await createTestDatabase(clock.now);
  const image = await createImage(database.db, buildMockNewImage());

  const imp = await createImp(
    database.db,
    buildMockNewImp({ imageName: image.name, imageArtifactId: image.id }),
  );

  return { ...database, imp };
}

test('it returns the stored checkpoint, made now on a 32 GiB disk', async () => {
  const ctx = await setupTest();

  const row = buildMockNewCheckpoint({ impId: ctx.imp.id });

  const checkpoint = await seedAdoptedCheckpoint(ctx.db, row);

  expect(checkpoint).toStrictEqual({
    id: row.id,
    impId: ctx.imp.id,
    label: row.label,
    createdAt: new Date(1_700_000_000_000),
    sizeBytes: row.sizeBytes,
    diskBytes: 32 * 1024 ** 3,
    storageKey: `${ctx.imp.id}/${row.id}`,
  });
});

test('it keeps the time and disk size it is given', async () => {
  const ctx = await setupTest();

  const row = buildMockNewCheckpoint({
    impId: ctx.imp.id,
    diskBytes: 1024 ** 3,
    createdAt: new Date(1_800_000_000_000),
  });

  const checkpoint = await seedAdoptedCheckpoint(ctx.db, row);

  expect(checkpoint).toStrictEqual({
    id: row.id,
    impId: ctx.imp.id,
    label: row.label,
    createdAt: new Date(1_800_000_000_000),
    sizeBytes: row.sizeBytes,
    diskBytes: 1024 ** 3,
    storageKey: `${ctx.imp.id}/${row.id}`,
  });
});

test('it emits one checkpointAdded', async () => {
  const ctx = await setupTest();
  const head = await ctx.db.log.readHead();

  const checkpoint = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ impId: ctx.imp.id }),
  );

  const logged = await readLoggedEvents(ctx.db, head);

  expect(logged).toStrictEqual([
    {
      ev: 'CheckpointAdded',
      name: ctx.imp.name,
      checkpoint,
      imp: ctx.imp,
      seq: head + 1,
      at: expect.any(Date),
    },
  ]);
});

test('it rejects a duplicate label on one imp', async () => {
  const ctx = await setupTest();

  await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ impId: ctx.imp.id, label: 'clean' }),
  );

  await expect(
    seedAdoptedCheckpoint(ctx.db, buildMockNewCheckpoint({ impId: ctx.imp.id, label: 'clean' })),
  ).rejects.toThrowWithMessage(Error, /UNIQUE constraint failed/u);
});

test.each([
  { label: 'clean', tags: (scope: string) => [{ scope, name: 'clean' }] },
  { label: null, tags: () => [] },
])('it holds the files for the imp, with the label $label as a tag', async (row) => {
  const ctx = await setupTest();

  const checkpoint = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ impId: ctx.imp.id, label: row.label }),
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

  expect({ tags, holders }).toStrictEqual({
    tags: row.tags(`imp:${ctx.imp.id}`),
    holders: [{ holder: `imp:${ctx.imp.id}` }],
  });
});
