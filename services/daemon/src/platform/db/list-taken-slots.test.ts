import { expect, test } from 'bun:test';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedSlotLease } from '../../test-utils/platform/seed-slot-lease';
import { allocateSlot } from './allocate-slot';
import { listTakenSlots } from './list-taken-slots';

test('it takes the slot of a lease that is open', async () => {
  const ctx = await createTestDatabase();

  await seedSlotLease(ctx, { slot: 0, state: 'open' });

  const taken = await listTakenSlots(ctx.db, 0);

  expect(taken).toStrictEqual(new Set([0]));
});

test('it takes the slot of a lease that is retiring, so no new imp gets it', async () => {
  const ctx = await createTestDatabase();

  await seedSlotLease(ctx, { slot: 0, state: 'retiring' });

  const slot = await allocateSlot(ctx.db, 4, 0);

  expect(slot).toBe(1);
});
