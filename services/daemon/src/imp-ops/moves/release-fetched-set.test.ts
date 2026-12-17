import { expect, test } from 'bun:test';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { runSql } from '../../test-utils/platform/run-sql';
import { readFetchedSetHeld, releaseFetchedSet } from './release-fetched-set';

async function setupTest() {
  const database = await createTestDatabase();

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

  return { db: database.db, holdArtifact };
}

test('#readFetchedSetHeld gives the artifacts that the ticket holds, and none of another ticket', async () => {
  const ctx = await setupTest();

  await ctx.holdArtifact('art-one', 'set:move-receive/ticket-a');
  await ctx.holdArtifact('art-two', 'set:move-receive/ticket-a');
  await ctx.holdArtifact('art-other', 'set:move-receive/ticket-b');

  const held = await readFetchedSetHeld(ctx.db, 'ticket-a');

  expect([...held].toSorted()).toStrictEqual(['art-one', 'art-two']);
});

test('#readFetchedSetHeld gives nothing for a ticket that holds no artifact', async () => {
  const ctx = await setupTest();

  await ctx.holdArtifact('art-other', 'set:move-receive/ticket-b');

  const held = await readFetchedSetHeld(ctx.db, 'ticket-a');

  expect(held).toStrictEqual([]);
});

test('#releaseFetchedSet releases each artifact that the ticket holds, under its holder', async () => {
  const ctx = await setupTest();

  await ctx.holdArtifact('art-one', 'set:move-receive/ticket-a');
  await ctx.holdArtifact('art-two', 'set:move-receive/ticket-a');

  const released: unknown[] = [];

  await releaseFetchedSet(
    {
      db: ctx.db,
      artifacts: {
        releaseArtifact: (id, options) => {
          released.push([id, options]);

          return Promise.resolve();
        },
      },
    },
    'ticket-a',
  );

  expect(released.toSorted()).toStrictEqual([
    ['art-one', { holder: 'set:move-receive/ticket-a' }],
    ['art-two', { holder: 'set:move-receive/ticket-a' }],
  ]);
});
