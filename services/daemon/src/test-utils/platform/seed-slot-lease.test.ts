import { expect, test } from 'bun:test';
import { listSlotLeases } from '../../core/life/leases/list-slot-leases';
import { createTestDatabase } from './create-test-database';
import { seedSlotLease } from './seed-slot-lease';

test('it stores a retiring lease on the slot', async () => {
  const ctx = await createTestDatabase();

  await seedSlotLease(ctx, { slot: 3, state: 'retiring' });

  const leases = await listSlotLeases(ctx.db);

  expect(leases).toMatchObject([{ slot: 3, impId: 'imp-3', state: 'retiring' }]);
});

test('it stores an open lease on the slot', async () => {
  const ctx = await createTestDatabase();

  await seedSlotLease(ctx, { slot: 3, state: 'open' });

  const leases = await listSlotLeases(ctx.db);

  expect(leases).toMatchObject([{ slot: 3, state: 'open' }]);
});
