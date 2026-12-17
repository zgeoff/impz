import { expect, test } from 'bun:test';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { createRoomHolds } from './create-room-holds';
import { releaseMoveRoom, releaseMoveRoomWithoutCopy } from './release-move-room';

async function setupTest() {
  const database = await createTestDatabase();

  const holds = createRoomHolds({
    withRoom: (_bytes, run) => run(),
  });

  const holdArtifact = async (id: string, holder: string) => {
    await runSql(
      database.db,
      `INSERT INTO artifacts (id, kind, storage_key, state, parts, size_bytes, created_at, last_used_at)
       VALUES (?, 'image', ?, 'ready', '["disk"]', 1, 1, 1)`,
      [id, `key-${id}`],
    );

    await runSql(database.db, 'INSERT INTO artifact_holders (artifact_id, holder) VALUES (?, ?)', [
      id,
      holder,
    ]);
  };

  const reserveBoth = async () => {
    await holds.reserve('ticket-a', 10);
    await holds.reserve('ticket-a/replay', 10);
  };

  const readHeld = () => ({
    ticket: holds.isHeld('ticket-a'),
    replay: holds.isHeld('ticket-a/replay'),
  });

  return { db: database.db, holds, holdArtifact, reserveBoth, readHeld };
}

test('#releaseMoveRoom lets go of the ticket room and the replay room, and twice does no harm', async () => {
  const ctx = await setupTest();

  await ctx.reserveBoth();
  await ctx.holds.reserve('ticket-b', 10);

  releaseMoveRoom(ctx.holds, 'ticket-a');
  releaseMoveRoom(ctx.holds, 'ticket-a');

  expect({ ...ctx.readHeld(), other: ctx.holds.isHeld('ticket-b') }).toStrictEqual({
    ticket: false,
    replay: false,
    other: true,
  });
});

test('#releaseMoveRoomWithoutCopy lets go of the room when the ticket holds no artifact', async () => {
  const ctx = await setupTest();

  await ctx.reserveBoth();
  await ctx.holdArtifact('art-other', 'set:move-receive/ticket-b');

  await releaseMoveRoomWithoutCopy(ctx.db, ctx.holds, 'ticket-a');

  expect(ctx.readHeld()).toStrictEqual({ ticket: false, replay: false });
});

test('#releaseMoveRoomWithoutCopy keeps the room when the ticket holds an artifact', async () => {
  const ctx = await setupTest();

  await ctx.reserveBoth();
  await ctx.holdArtifact('art-one', 'set:move-receive/ticket-a');

  await releaseMoveRoomWithoutCopy(ctx.db, ctx.holds, 'ticket-a');

  expect(ctx.readHeld()).toStrictEqual({ ticket: true, replay: true });
});
