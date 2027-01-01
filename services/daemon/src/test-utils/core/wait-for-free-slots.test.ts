import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { listSlotLeases } from '../../core/life/leases/list-slot-leases';
import { waitForFreeSlots } from './wait-for-free-slots';

test('it returns once the parts let go of the slot of a removed imp', async () => {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const freed = Promise.withResolvers<void>();

  const ctx = await startTestImpd(stack, {
    boundaries: {
      startParts: [{ name: 'traffic', hooks: { afterSlotFreed: () => freed.promise } }],
    },
  });

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.impd.imps.createImp({ name: 'dev' });

  await ctx.impd.imps.destroyImp({ id: imp.id, by: 'impd' });

  const held = await listSlotLeases(ctx.db);

  freed.resolve();

  await waitForFreeSlots(ctx.db);

  const left = await listSlotLeases(ctx.db);

  expect([held.length, left.length]).toStrictEqual([1, 0]);
});
