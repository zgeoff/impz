import { expect, test } from 'bun:test';
import { createImp } from '../../platform/db/list-imps';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { ImpdError } from '../../platform/errors/impd-error';
import { buildMockNewCheckpoint } from '../../test-utils/imp-ops/build-mock-new-checkpoint';
import { seedAdoptedCheckpoint } from '../../test-utils/imp-ops/seed-adopted-checkpoint';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { readLoggedEvents } from '../../test-utils/platform/read-logged-events';
import { seedCheckpointForkHeld } from '../../test-utils/platform/seed-checkpoint-fork-held';
import { checkpointCopies } from './checkpoint-copies';
import { listCheckpoints } from './checkpoint-record';

async function setupTest() {
  const database = await createTestDatabase();
  const imp = await createImp(database.db, buildMockNewImp());

  return { ...database, imp };
}

test.each([
  { path: 'same', ids: ['cp-older', 'cp-newer'] },
  { path: 'kept', ids: ['cp-older', 'cp-newer'] },
] as const)('#readCopied reads what a $path copy brings along, oldest first', async (row) => {
  const ctx = await setupTest();

  await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({
      id: 'cp-newer',
      impId: ctx.imp.id,
      label: 'newer',
      createdAt: new Date('2026-10-02T00:00:00Z'),
    }),
  );

  await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({
      id: 'cp-older',
      impId: ctx.imp.id,
      label: 'older',
      createdAt: new Date('2026-10-01T00:00:00Z'),
    }),
  );

  const copied = await checkpointCopies.readCopied(row.path, ctx.db, ctx.imp.id);

  expect(copied.map((checkpoint) => checkpoint.id)).toStrictEqual([...row.ids]);
});

test('#readCopied leaves out a deleted checkpoint that only a fork holds', async () => {
  const ctx = await setupTest();

  const checkpoint = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ impId: ctx.imp.id }),
  );

  await seedCheckpointForkHeld(ctx, {
    checkpointId: checkpoint.id,
    impId: ctx.imp.id,
    forkId: 'fork',
  });

  const copied = await checkpointCopies.readCopied('kept', ctx.db, ctx.imp.id);

  expect(copied).toStrictEqual([]);
});

test.each(['clean', 'sleep', null])(
  '#writeCopied gives saved files to the imp as a checkpoint labelled %p',
  async (label) => {
    const ctx = await setupTest();

    // files that another imp's disk was saved into
    const saved = await seedAdoptedCheckpoint(
      ctx.db,
      buildMockNewCheckpoint({ impId: 'ash', label: null }),
    );

    const head = await ctx.db.log.readHead();

    await withImpTransaction(ctx.db, (trx, atMs) =>
      checkpointCopies.writeCopied(trx, ctx.imp.id, { id: saved.id, label }, atMs),
    );

    const listed = await listCheckpoints(ctx.db, ctx.imp.id);
    const logged = await readLoggedEvents(ctx.db, head);

    const checkpoint = { ...saved, impId: ctx.imp.id, label };

    expect({ listed, logged }).toStrictEqual({
      listed: [checkpoint],
      logged: [
        {
          ev: 'CheckpointAdded',
          name: ctx.imp.name,
          checkpoint,
          imp: ctx.imp,
          seq: head + 1,
          at: expect.any(Date),
        },
      ],
    });
  },
);

test('#dropCopied takes back every checkpoint of the imp, and none of another', async () => {
  const ctx = await setupTest();

  const first = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-1', impId: ctx.imp.id, label: 'one' }),
  );

  const second = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-2', impId: ctx.imp.id, label: null }),
  );

  const other = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ id: 'cp-3', impId: 'ash' }),
  );

  const head = await ctx.db.log.readHead();

  await withImpTransaction(ctx.db, (trx, atMs) =>
    checkpointCopies.dropCopied(trx, ctx.imp.id, atMs),
  );

  const logged = await readLoggedEvents(ctx.db, head);

  const removed = logged.flatMap((event) =>
    event.ev === 'CheckpointRemoved' ? [event.checkpoint] : [],
  );

  expect({
    listed: await listCheckpoints(ctx.db, ctx.imp.id),
    others: await listCheckpoints(ctx.db, 'ash'),
    removed,
  }).toStrictEqual({ listed: [], others: [other], removed: [second, first] });
});

test('#writeCopied refuses a label that another checkpoint of the imp has', async () => {
  const ctx = await setupTest();

  await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ impId: ctx.imp.id, label: 'clean' }),
  );

  const saved = await seedAdoptedCheckpoint(
    ctx.db,
    buildMockNewCheckpoint({ impId: 'ash', label: null }),
  );

  await expect(
    withImpTransaction(ctx.db, (trx, atMs) =>
      checkpointCopies.writeCopied(trx, ctx.imp.id, { id: saved.id, label: 'clean' }, atMs),
    ),
  ).rejects.toThrowWithMessage(ImpdError, /clean/u);
});
