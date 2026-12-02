import { expect, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { listSlotLeases } from '../../platform/db/list-slot-leases';
import { listTakenSlots } from '../../platform/db/list-taken-slots';
import { buildStubLeaseDrain } from '../../test-utils/host-net/build-stub-lease-drain';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { deriveSlotAddress, parseSubnet } from '../net/derive-slot-address';
import type { TapDevices } from '../net/tap-devices';
import { buildHostTapLink } from './build-host-tap-link';
import { createHostTapGuestNetwork } from './create-host-tap-guest-network';

async function setupTest() {
  const database = await createTestDatabase();

  const plan = { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 };
  const setups: string[] = [];
  const removals: string[] = [];
  const timers: (() => void)[] = [];
  let leaseCount = 0;

  const taps: TapDevices = {
    setupTap: (address) => {
      setups.push(address.tap);

      return Promise.resolve();
    },
    removeTap: (tap) => {
      removals.push(tap);

      return Promise.resolve();
    },
  };

  const network = createHostTapGuestNetwork({
    db: database.db,
    taps,
    findAddress: (slot) => deriveSlotAddress(slot, plan),
    isJailed: false,
    startTimer: (fire) => {
      timers.push(fire);

      return () => {};
    },
    mintLeaseId: () => {
      leaseCount += 1;

      return `lease-${String(leaseCount)}`;
    },
  });

  return {
    db: database.db,
    network,
    setups,
    removals,
    timers,
    slotLink: (slot: number) => buildHostTapLink(deriveSlotAddress(slot, plan)),
  };
}

test('#setupSlot writes an open host-tap lease on the slot tap and creates the tap', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  expect([lease, ctx.setups]).toStrictEqual([
    {
      slot: 1,
      impId: 'imp-a',
      leaseId: 'lease-1',
      state: 'open',
      outsideIp: '10.66.0.6',
      outsideIp6: null,
      link: ctx.slotLink(1),
      attachment: { kind: 'host-tap', tap: 'imp1' },
    },
    ['imp1'],
  ]);
});

test('#setupSlot reuses the lease of the same imp and writes no second row', async () => {
  const ctx = await setupTest();

  const claim = { slot: 1, impId: 'imp-a', link: ctx.slotLink(1), state: 'open' as const };

  const first = await ctx.network.setupSlot(claim);
  const second = await ctx.network.setupSlot(claim);
  const rows = await listSlotLeases(ctx.db);

  expect([second, rows]).toStrictEqual([first, [first]]);
});

test('#setupSlot refuses a slot that the lease of another imp holds', async () => {
  const ctx = await setupTest();

  await ctx.network.setupSlot({ slot: 1, impId: 'imp-a', link: ctx.slotLink(1), state: 'open' });

  const refused = ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-b',
    link: ctx.slotLink(1),
    state: 'open',
  });

  expect(refused).rejects.toThrow(/held by the lease of imp imp-a/u);
});

test('#findLease skips a lease that is retiring', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  ctx.network.registerDrain(buildStubLeaseDrain('stuck', () => Promise.reject(new Error('stuck'))));

  await ctx.network.releaseSlot(lease).catch(() => {});

  const found = await ctx.network.findLease({ slot: 1 });

  expect(found).toBeNull();
});

test('#findLease returns an open lease by slot, address and lease ID', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  const bySlot = await ctx.network.findLease({ slot: 1 });
  const byAddress = await ctx.network.findLease({ outsideIp: '10.66.0.6' });
  const byLeaseID = await ctx.network.findLease({ leaseId: 'lease-1' });

  expect([bySlot, byAddress, byLeaseID]).toStrictEqual([lease, lease, lease]);
});

test('#openLease opens a claiming lease', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'claiming',
  });

  await ctx.network.openLease(lease);

  const found = await ctx.network.findLease({ slot: 1 });

  expect(found).toStrictEqual({ ...lease, state: 'open' });
});

test('#releaseSlot removes the tap, runs each drain once and deletes the row', async () => {
  const ctx = await setupTest();

  const egress = buildStubLeaseDrain('egress');
  const broker = buildStubLeaseDrain('broker');

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  ctx.network.registerDrain(egress);
  ctx.network.registerDrain(broker);

  await ctx.network.releaseSlot(lease);

  const rows = await listSlotLeases(ctx.db);

  expect([ctx.removals, egress.calls, broker.calls, rows]).toStrictEqual([['imp1'], 1, 1, []]);
});

test('#releaseSlot keeps a lease retiring and its slot taken when a drain fails, and frees the slot on a retry that succeeds', async () => {
  const ctx = await setupTest();

  let isBroken = true;

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  ctx.network.registerDrain(
    buildStubLeaseDrain('broker', () =>
      isBroken ? Promise.reject(new Error('down')) : Promise.resolve(),
    ),
  );

  const failed = ctx.network.releaseSlot(lease);

  await failed.catch(() => {});

  const takenAfterFailure = await listTakenSlots(ctx.db, 0);

  isBroken = false;

  await ctx.network.releaseSlot(lease);

  const takenAfterRetry = await listTakenSlots(ctx.db, 0);

  expect(failed).rejects.toThrow(/stays retiring: drain broker failed/u);
  expect([takenAfterFailure, takenAfterRetry]).toStrictEqual([new Set([1]), new Set()]);
});

test('#releaseSlot fails and keeps the lease retiring when a drain runs over its limit', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  ctx.network.registerDrain(buildStubLeaseDrain('conntrack', () => new Promise(() => {})));

  const releasing = ctx.network.releaseSlot(lease);

  await waitFor(() => {
    expect(ctx.timers).toHaveLength(1);
  });

  ctx.timers[0]?.();

  await releasing.catch(() => {});

  const rows = await listSlotLeases(ctx.db);
  const taken = await listTakenSlots(ctx.db, 0);

  expect(releasing).rejects.toThrow(/drain conntrack timed-out/u);
  expect([rows, taken]).toStrictEqual([[{ ...lease, state: 'retiring' }], new Set([1])]);
});

test('#releaseSlot returns when the lease is already gone', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  await ctx.network.releaseSlot(lease);
  await ctx.network.releaseSlot(lease);

  expect(ctx.removals).toStrictEqual(['imp1']);
});

test('#listRetiringLeases lists only the leases whose release is not finished', async () => {
  const ctx = await setupTest();

  await ctx.network.setupSlot({ slot: 1, impId: 'imp-a', link: ctx.slotLink(1), state: 'open' });

  const stuck = await ctx.network.setupSlot({
    slot: 2,
    impId: 'imp-b',
    link: ctx.slotLink(2),
    state: 'open',
  });

  ctx.network.registerDrain(buildStubLeaseDrain('stuck', () => Promise.reject(new Error('stuck'))));

  await ctx.network.releaseSlot(stuck).catch(() => {});

  const retiring = await ctx.network.listRetiringLeases();

  expect(retiring).toStrictEqual([{ ...stuck, state: 'retiring' }]);
});
