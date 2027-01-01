import { expect, mock, test } from 'bun:test';
import { waitFor } from '@zgeoff/testing';
import { buildHostTapLink } from '../../../host-net/leases/build-host-tap-link';
import { parsePrefix64 } from '../../../host-net/net/derive-guest-ip6';
import { deriveSlotAddress, parseSubnet } from '../../../host-net/net/derive-slot-address';
import type { TapDevices } from '../../../host-net/net/tap-devices';
import { wireGuestNetwork } from '../../../impd/wire-guest-network';
import { createTestBackground } from '../../../test-utils/platform/create-test-background';
import { createTestDatabase } from '../../../test-utils/platform/create-test-database';
import { listTakenSlots } from '../../create/list-taken-slots';
import { createStartHooks } from '../hooks/create-start-hooks';
import type { StartPart } from '../hooks/types';
import { listSlotLeases } from './list-slot-leases';

async function setupTest() {
  const database = await createTestDatabase();

  const plan = {
    subnet: parseSubnet('10.66.0.0/16'),
    portBase: 20_000,
    prefix6: parsePrefix64('fd00:1::/64'),
  };

  const setups: string[] = [];
  const removals: string[] = [];
  const timers: (() => void)[] = [];
  const parts: StartPart[] = [];
  const failures: unknown[] = [];
  let leaseCount = 0;

  const startHooks = createStartHooks({
    parts,
    startTimer: (fire) => {
      timers.push(fire);

      return () => {};
    },
  });

  const background = createTestBackground((failure) => {
    failures.push(failure);
  });

  const taps: TapDevices = {
    setupTap: (address) => {
      setups.push(address.tap);

      return Promise.resolve();
    },
    removeTap: (tap) => {
      removals.push(tap);

      return Promise.resolve();
    },
    readMac: () => null,
  };

  const startNetwork = () =>
    wireGuestNetwork({
      namespace: null,
      db: database.db,
      taps,
      findAddress: (slot) => deriveSlotAddress(slot, plan),
      isJailed: false,
      runAfterSlotFreed: startHooks.runAfterSlotFreed,
      background,
      mintLeaseId: () => {
        leaseCount += 1;

        return `lease-${String(leaseCount)}`;
      },
    });

  return {
    db: database.db,
    network: startNetwork(),
    startNetwork,
    setups,
    removals,
    timers,
    parts,
    failures,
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
      outsideIp6: 'fd00:1::a42:6',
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

  await expect(refused).rejects.toThrow(/held by the lease of imp imp-a/u);
});

test.each([
  [{ slot: 1 }],
  [{ outsideIp: '10.66.0.6' }],
  [{ outsideIp: '::ffff:10.66.0.6' }],
  [{ outsideIp: 'fd00:1::a42:6' }],
])('#findLease skips a lease that is retiring, by %p', async (by) => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  ctx.parts.push({
    name: 'broker',
    hooks: { afterSlotFreed: () => Promise.reject(new Error('stuck')) },
  });

  await ctx.network.releaseSlot(lease).catch(() => {});

  expect(ctx.network.findLease(by)).toBeNull();
});

test('#findLease returns an open lease by slot, address and lease ID', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  const bySlot = ctx.network.findLease({ slot: 1 });
  const byAddress = ctx.network.findLease({ outsideIp: '10.66.0.6' });
  const byLeaseID = ctx.network.findLease({ leaseId: 'lease-1' });

  expect([bySlot, byAddress, byLeaseID]).toStrictEqual([lease, lease, lease]);
});

test.each([
  ['::ffff:10.66.0.6', 'an IPv4-mapped IPv6 address'],
  ['fd00:1::a42:6', 'an IPv6 address'],
  ['FD00:0001:0:0:0:0:A42:6', 'an IPv6 address in long form'],
])('#findLease returns the open lease of %s, %s', async (outsideIp) => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  expect(ctx.network.findLease({ outsideIp })).toStrictEqual(lease);
});

test.each([
  [undefined, 'no address'],
  ['not-an-address', 'a name'],
  ['10.66.0.10', 'an address with no lease'],
  ['fd00:1::a42:a', 'an IPv6 address with no lease'],
])('#findLease returns no lease for %p, %s', async (outsideIp) => {
  const ctx = await setupTest();

  await ctx.network.setupSlot({ slot: 1, impId: 'imp-a', link: ctx.slotLink(1), state: 'open' });

  expect(ctx.network.findLease({ outsideIp })).toBeNull();
});

test('#setupSlot refuses a claiming lease, because a host tap cannot close the guest network', async () => {
  const ctx = await setupTest();

  const refused = ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'claiming',
  });

  await expect(refused).rejects.toThrow('cannot be claimed');

  const rows = await listSlotLeases(ctx.db);

  expect(rows).toStrictEqual([]);
});

test('#openLease throws for a lease that is gone', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  await ctx.network.releaseSlot(lease);

  await expect(ctx.network.openLease(lease)).rejects.toThrow('is gone');
});

test('#releaseSlot removes the tap, tells each part once and deletes the row', async () => {
  const ctx = await setupTest();

  const freeEgress = mock(() => Promise.resolve());
  const freeBroker = mock(() => Promise.resolve());

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  ctx.parts.push(
    { name: 'network-policy', hooks: { afterSlotFreed: freeEgress } },
    { name: 'broker', hooks: { afterSlotFreed: freeBroker } },
  );

  await ctx.network.releaseSlot(lease);

  const rows = await listSlotLeases(ctx.db);

  expect([
    ctx.removals,
    freeEgress.mock.calls.length,
    freeBroker.mock.calls.length,
    rows,
  ]).toStrictEqual([['imp1'], 1, 1, []]);
});

test('#releaseSlot keeps a lease retiring and its slot taken when a part fails, and frees the slot on a retry that succeeds', async () => {
  const ctx = await setupTest();

  let isBroken = true;

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  ctx.parts.push({
    name: 'broker',
    hooks: {
      afterSlotFreed: () => (isBroken ? Promise.reject(new Error('down')) : Promise.resolve()),
    },
  });

  const failed = ctx.network.releaseSlot(lease);

  await failed.catch(() => {});

  const takenAfterFailure = await listTakenSlots(ctx.db);

  isBroken = false;

  await ctx.network.releaseSlot(lease);

  const takenAfterRetry = await listTakenSlots(ctx.db);

  await expect(failed).rejects.toThrow('slot 1 stays taken: no answer from broker');

  expect([takenAfterFailure, takenAfterRetry]).toStrictEqual([new Set([1]), new Set()]);
});

test('#releaseSlot fails and keeps the lease retiring when a part runs over its limit', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  ctx.parts.push({
    name: 'network-policy',
    hooks: { afterSlotFreed: () => new Promise(() => {}) },
  });

  const releasing = ctx.network.releaseSlot(lease);

  await waitFor(() => {
    expect(ctx.timers).toHaveLength(1);
  });

  ctx.timers[0]?.();

  await releasing.catch(() => {});

  const rows = await listSlotLeases(ctx.db);
  const taken = await listTakenSlots(ctx.db);

  await expect(releasing).rejects.toThrow('slot 1 stays taken: no answer from network-policy');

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

  ctx.parts.push({
    name: 'broker',
    hooks: { afterSlotFreed: () => Promise.reject(new Error('stuck')) },
  });

  await ctx.network.releaseSlot(stuck).catch(() => {});

  const retiring = await ctx.network.listRetiringLeases();

  expect(retiring).toStrictEqual([{ ...stuck, state: 'retiring' }]);
});

test('#releaseSlot joins the attempt in flight when a retry comes, and frees the slot only when its part finishes', async () => {
  const ctx = await setupTest();

  const held = Promise.withResolvers<void>();
  const freeBroker = mock(() => held.promise);

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  ctx.parts.push({ name: 'broker', hooks: { afterSlotFreed: freeBroker } });

  const first = ctx.network.releaseSlot(lease);

  await waitFor(() => {
    expect(freeBroker).toHaveBeenCalledTimes(1);
  });

  const retry = ctx.network.releaseSlot(lease);

  const takenWhileHeld = await listTakenSlots(ctx.db);

  held.resolve();

  await Promise.all([first, retry]);

  const rows = await listSlotLeases(ctx.db);

  expect([takenWhileHeld, freeBroker.mock.calls.length, ctx.removals, rows]).toStrictEqual([
    new Set([1]),
    1,
    ['imp1'],
    [],
  ]);
});

test('#releaseSlot makes a retry wait for a part that ran over its limit, so the slot is not freed while the part still works', async () => {
  const ctx = await setupTest();

  const slow = Promise.withResolvers<void>();
  const freeEgress = mock(() => slow.promise);

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  ctx.parts.push({ name: 'network-policy', hooks: { afterSlotFreed: freeEgress } });

  const first = ctx.network.releaseSlot(lease);

  await waitFor(() => {
    expect(ctx.timers).toHaveLength(1);
  });

  ctx.timers[0]?.();

  await first.catch(() => {});

  const retry = ctx.network.releaseSlot(lease);

  await waitFor(() => {
    expect(ctx.timers).toHaveLength(2);
  });

  const takenWhileSlow = await listTakenSlots(ctx.db);

  slow.resolve();

  await retry;

  const rows = await listSlotLeases(ctx.db);

  expect([takenWhileSlow, freeEgress.mock.calls.length, rows]).toStrictEqual([new Set([1]), 1, []]);
});

test('#leaveSlot returns once the device is gone, and frees the slot when its part finishes', async () => {
  const ctx = await setupTest();

  const slow = Promise.withResolvers<void>();

  await ctx.network.setupSlot({ slot: 1, impId: 'imp-a', link: ctx.slotLink(1), state: 'open' });

  ctx.parts.push({ name: 'broker', hooks: { afterSlotFreed: () => slow.promise } });

  await ctx.network.leaveSlot('imp-a');

  const takenAfterLeave = await listTakenSlots(ctx.db);

  slow.resolve();

  await waitFor(async () => {
    const rows = await listSlotLeases(ctx.db);

    expect(rows).toStrictEqual([]);
  });

  expect([takenAfterLeave, ctx.removals]).toStrictEqual([new Set([1]), ['imp1']]);
});

test('#leaveSlot leaves the slot taken and reports the part when the part gives no answer', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  ctx.parts.push({
    name: 'broker',
    hooks: { afterSlotFreed: () => Promise.reject(new Error('stuck')) },
  });

  await ctx.network.leaveSlot('imp-a');

  await waitFor(() => {
    expect(ctx.failures).toStrictEqual([new Error('slot 1 stays taken: no answer from broker')]);
  });

  const retiring = await ctx.network.listRetiringLeases();

  expect(retiring).toStrictEqual([{ ...lease, state: 'retiring' }]);
});

test('#waitForReleases returns once the slot of a removed imp is free', async () => {
  const ctx = await setupTest();

  const slow = Promise.withResolvers<void>();
  const askSlotFreed = mock(() => slow.promise);

  await ctx.network.setupSlot({ slot: 1, impId: 'imp-a', link: ctx.slotLink(1), state: 'open' });

  ctx.parts.push({ name: 'broker', hooks: { afterSlotFreed: askSlotFreed } });

  await ctx.network.leaveSlot('imp-a');

  const waiting = ctx.network.waitForReleases();

  await waitFor(() => {
    expect(askSlotFreed).toHaveBeenCalledOnce();
  });

  slow.resolve();

  await waiting;

  const rows = await listSlotLeases(ctx.db);

  expect(rows).toStrictEqual([]);
});

test('#waitForReleases returns when a part gives no answer', async () => {
  const ctx = await setupTest();

  await ctx.network.setupSlot({ slot: 1, impId: 'imp-a', link: ctx.slotLink(1), state: 'open' });

  ctx.parts.push({
    name: 'broker',
    hooks: { afterSlotFreed: () => Promise.reject(new Error('stuck')) },
  });

  await ctx.network.leaveSlot('imp-a');
  await ctx.network.waitForReleases();

  const taken = await listTakenSlots(ctx.db);

  expect(taken).toStrictEqual(new Set([1]));
});

test('#leaveSlot returns for an imp with no lease', async () => {
  const ctx = await setupTest();

  await ctx.network.leaveSlot('imp-a');

  expect([ctx.removals, ctx.failures]).toStrictEqual([[], []]);
});

test('#ensureSlots loads the open leases that #findLease returns after a restart', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'imp-a',
    link: ctx.slotLink(1),
    state: 'open',
  });

  const restarted = ctx.startNetwork();

  await restarted.ensureSlots();

  expect(restarted.findLease({ slot: 1 })).toStrictEqual(lease);
});

test.each([
  { slot: 2, impId: 'cedar' },
  { slot: 1, impId: 'ash' },
])(
  '#releaseSlot ignores a handle with the right ID but the wrong slot or imp ($slot, $impId)',
  async (row) => {
    const ctx = await setupTest();

    const lease = await ctx.network.setupSlot({
      slot: 1,
      impId: 'cedar',
      link: ctx.slotLink(1),
      state: 'open',
    });

    await ctx.network.releaseSlot({ ...lease, ...row });

    expect([ctx.network.findLease({ slot: 1 }), ctx.removals]).toStrictEqual([lease, []]);
  },
);

test('#releaseSlot runs a valid release independently of a mismatched handle', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 1,
    impId: 'cedar',
    link: ctx.slotLink(1),
    state: 'open',
  });

  await Promise.all([
    ctx.network.releaseSlot({ ...lease, slot: 2 }),
    ctx.network.releaseSlot(lease),
  ]);

  expect(ctx.removals).toStrictEqual(['imp1']);
});
