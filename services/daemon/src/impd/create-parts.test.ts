import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    guest: {},
    boundaries: { parts: 'none' },
    openDatabase: async (now) => {
      const db = await openMigratedCopy(now);

      try {
        const rows = await db.selectFrom('imp_leases').selectAll().execute();

        invariant(rows.length === 0, 'Expected migration 013 to leave an empty table.');

        await db.schema.dropTable('imp_leases').execute();

        return db;
      } catch (error) {
        await db.destroy();

        throw error;
      }
    },
  });

  await ctx.createTestImage('base');

  return ctx;
}

test('it starts with an empty list and creates, sleeps and wakes an imp', async () => {
  const ctx = await setupTest();
  const imp = await createReadyImp(ctx.client, { name: 'orchard' });

  await ctx.client.imps.sleep({ name: imp.name });

  const sleeping = await ctx.client.imps.get({ name: imp.name });

  await ctx.client.imps.wake({ name: imp.name });

  const awake = await ctx.client.imps.get({ name: imp.name });

  expect({ parts: ctx.impd.parts, sleeping, awake }).toMatchObject({
    parts: [],
    sleeping: { id: imp.id, state: 'sleeping' },
    awake: { id: imp.id, state: 'running' },
  });
});
