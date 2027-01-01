import { expect, mock, test } from 'bun:test';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { removeSlotLease } from '../../../core/life/leases/remove-slot-lease';
import { writeSlotLease } from '../../../core/life/leases/write-slot-lease';
import { isRefused } from '../../../core/tables/refused';
import type { ImpID } from '../../../core/tables/types';
import { buildImpdLog } from '../../../impd/build-impd-log';
import { buildMockSlotLease } from '../../../test-utils/host-net/build-mock-slot-lease';
import { createTestPolicyCore } from '../../../test-utils/network/create-test-policy-core';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { runSql } from '../../../test-utils/platform/run-sql';
import type { EgressEnforcement } from '../egress-enforcement';
import { createOwedFlushes } from './create-owed-flushes';

async function setupTest() {
  const database = await createTestDatabase();
  const core = await createTestPolicyCore(database.db);

  const flush = mock<EgressEnforcement['flush']>(() => Promise.resolve({ kind: 'applied' }));

  const owed = createOwedFlushes({
    storage: core.storage,
    leases: core.leases,
    enforcement: { flush },
    log: buildImpdLog('egress'),
  });

  return { db: database.db, transact: core.transact, flush, owed };
}

test('it ends the connections of both addresses of a lease once', async () => {
  const ctx = await setupTest();

  await writeSlotLease(
    ctx.db,
    buildMockSlotLease({
      impId: 'imp-a',
      leaseId: 'lease-a',
      outsideIp: '10.66.0.2',
      outsideIp6: 'fd00:1::a42:2',
    }),
  );

  await ctx.transact((trx) => ctx.owed.addForImp(trx, toTagged<ImpID>('imp-a')));
  await ctx.owed.runOwed([]);
  await ctx.owed.runOwed([]);

  const flushed = ctx.flush.mock.calls.map(([source, peer]) => [
    source.address,
    source.address6,
    peer?.address,
  ]);

  expect(flushed).toStrictEqual([['10.66.0.2', 'fd00:1::a42:2', undefined]]);
});

test('it owes nothing for an imp that holds no lease', async () => {
  const ctx = await setupTest();
  const owed = await ctx.transact((trx) => ctx.owed.addForImp(trx, toTagged<ImpID>('imp-a')));

  expect(owed).toStrictEqual([]);
});

test('it stores one order for a lease that owes one already, and says a second change owes it too', async () => {
  const ctx = await setupTest();

  await writeSlotLease(ctx.db, buildMockSlotLease({ impId: 'imp-a', leaseId: 'lease-a' }));

  await ctx.transact((trx) => ctx.owed.addForImp(trx, toTagged<ImpID>('imp-a')));

  const second = await ctx.transact((trx) => ctx.owed.addForImp(trx, toTagged<ImpID>('imp-a')));

  invariant(!isRefused(second));

  ctx.flush.mockResolvedValueOnce({ kind: 'refused', reason: 'conntrack is busy' });

  const why = await ctx.owed.runOwed(second);
  const kept = await runSql(ctx.db, 'SELECT lease_id FROM owed_flushes');

  expect({ why, kept }).toStrictEqual({
    why: 'conntrack is busy',
    kept: [{ lease_id: 'lease-a' }],
  });
});

test('it keeps the order of an earlier change when a later one is put back', async () => {
  const ctx = await setupTest();

  await writeSlotLease(ctx.db, buildMockSlotLease({ impId: 'imp-a', leaseId: 'lease-a' }));

  await ctx.transact((trx) => ctx.owed.addForImp(trx, toTagged<ImpID>('imp-a')));

  await ctx.transact(async (trx) => {
    const owed = await ctx.owed.addForImp(trx, toTagged<ImpID>('imp-a'));

    await ctx.owed.removeOwed(trx, owed);

    return null;
  });

  await expect(runSql(ctx.db, 'SELECT lease_id FROM owed_flushes')).resolves.toStrictEqual([
    { lease_id: 'lease-a' },
  ]);
});

test('it says why when it cannot read what is owed', async () => {
  const ctx = await setupTest();

  await writeSlotLease(ctx.db, buildMockSlotLease({ impId: 'imp-a' }));

  const owed = await ctx.transact((trx) => ctx.owed.addForImp(trx, toTagged<ImpID>('imp-a')));

  invariant(!isRefused(owed));

  await runSql(ctx.db, 'ALTER TABLE owed_flushes RENAME TO lost_flushes');

  await expect(ctx.owed.runOwed(owed)).resolves.toBe('no such table: owed_flushes');
});

test('it keeps what failed for the next run, and ends the rest', async () => {
  const ctx = await setupTest();

  await writeSlotLease(ctx.db, buildMockSlotLease({ impId: 'imp-a', leaseId: 'lease-a' }));

  await writeSlotLease(
    ctx.db,
    buildMockSlotLease({ slot: 1, impId: 'imp-b', leaseId: 'lease-b', outsideIp: '10.66.0.6' }),
  );

  ctx.flush.mockResolvedValueOnce({ kind: 'refused', reason: 'conntrack is busy' });

  await ctx.transact((trx) => ctx.owed.addForImp(trx, toTagged<ImpID>('imp-a')));

  const ended = await ctx.transact((trx) => ctx.owed.addForImp(trx, toTagged<ImpID>('imp-b')));

  invariant(!isRefused(ended));

  const why = await ctx.owed.runOwed(ended);
  const kept = await runSql(ctx.db, 'SELECT lease_id FROM owed_flushes');

  expect({ why, kept }).toStrictEqual({ why: null, kept: [{ lease_id: 'lease-a' }] });
});

test('it ends the connections of a pair, and drops the order when a lease of it has ended', async () => {
  const ctx = await setupTest();

  await writeSlotLease(
    ctx.db,
    buildMockSlotLease({ impId: 'imp-a', leaseId: 'lease-a', outsideIp: '10.66.0.2' }),
  );

  await writeSlotLease(
    ctx.db,
    buildMockSlotLease({ slot: 1, impId: 'imp-b', leaseId: 'lease-b', outsideIp: '10.66.0.6' }),
  );

  await writeSlotLease(
    ctx.db,
    buildMockSlotLease({ slot: 2, impId: 'imp-c', leaseId: 'lease-c', outsideIp: '10.66.0.10' }),
  );

  await ctx.transact((trx) =>
    ctx.owed.addForPairs(trx, [
      [toTagged<ImpID>('imp-a'), toTagged<ImpID>('imp-b')],
      [toTagged<ImpID>('imp-a'), toTagged<ImpID>('imp-c')],
    ]),
  );

  await removeSlotLease(ctx.db, 'lease-c');

  await ctx.owed.runOwed([]);

  const kept = await runSql(ctx.db, 'SELECT id FROM owed_flushes');

  const flushed = ctx.flush.mock.calls.map(([source, peer]) => [source.address, peer?.address]);

  expect({ kept, flushed }).toStrictEqual({ kept: [], flushed: [['10.66.0.2', '10.66.0.6']] });
});

test('it takes back the orders of a change that is put back', async () => {
  const ctx = await setupTest();

  await writeSlotLease(ctx.db, buildMockSlotLease({ impId: 'imp-a' }));

  await ctx.transact(async (trx) => {
    const owed = await ctx.owed.addForImp(trx, toTagged<ImpID>('imp-a'));

    await ctx.owed.removeOwed(trx, owed);

    return null;
  });

  await ctx.owed.runOwed([]);

  expect(ctx.flush).not.toHaveBeenCalled();
});
