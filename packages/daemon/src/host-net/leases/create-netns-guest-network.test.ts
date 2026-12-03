import { expect, test } from 'bun:test';
import { listSlotLeases } from '../../platform/db/list-slot-leases';
import { buildStubLeaseDrain } from '../../test-utils/host-net/build-stub-lease-drain';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { deriveSlotAddress, parseSubnet } from '../net/derive-slot-address';
import type { NetnsDevices } from '../net/netns-devices';
import type { TapDevices } from '../net/tap-devices';
import { buildHostTapLink } from './build-host-tap-link';
import { createHostTapGuestNetwork } from './create-host-tap-guest-network';
import { createNetnsGuestNetwork } from './create-netns-guest-network';

async function setupTest() {
  const database = await createTestDatabase();

  const plan = { subnet: parseSubnet('10.66.0.0/16'), portBase: 20_000 };
  const events: string[] = [];

  const present = new Set<string>();

  const ruleSetups: string[] = [];
  let leaseCount = 0;

  const taps: TapDevices = {
    setupTap: (address) => {
      events.push(`tap up ${address.tap}`);

      return Promise.resolve();
    },
    removeTap: (tap) => {
      events.push(`tap down ${tap}`);

      return Promise.resolve();
    },
    readMac: () => null,
  };

  const devices: NetnsDevices = {
    setupNamespace: (request) => {
      events.push(`namespace up ${request.netns}`);
      ruleSetups.push(`${request.netns} ${request.outsideIp} ${request.link.ip}`);
      present.add(request.netns);

      return Promise.resolve();
    },
    setupStandalone: () => Promise.resolve(),
    removeNamespace: (netns) => {
      events.push(`namespace down ${netns}`);
      present.delete(netns);

      return Promise.resolve();
    },
    probeNamespace: (netns) => present.has(netns),
  };

  const findAddress = (slot: number) => deriveSlotAddress(slot, plan);

  const mintLeaseId = () => {
    leaseCount += 1;

    return `lease-${String(leaseCount)}`;
  };

  const shared = {
    db: database.db,
    taps,
    findAddress,
    isJailed: false,
    startTimer: () => () => {},
    mintLeaseId,
  };

  return {
    db: database.db,
    events,
    present,
    ruleSetups,
    network: createNetnsGuestNetwork({
      ...shared,
      devices,
      instance: 'dev1',
      ports: { broker: 7000, resolver: 7053 },
    }),
    startNetwork: () =>
      createNetnsGuestNetwork({
        ...shared,
        devices,
        instance: 'dev1',
        ports: { broker: 7000, resolver: 7053 },
      }),
    hostTapNetwork: createHostTapGuestNetwork(shared),
    slotLink: (slot: number) => buildHostTapLink(findAddress(slot)),
  };
}

test('#setupSlot writes an open netns lease named from the instance and builds its namespace', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'open',
  });

  expect([lease.attachment, ctx.events]).toStrictEqual([
    { kind: 'netns', netns: 'imp-dev1-7', tap: 'tap0', hostIf: 'imp7' },
    ['namespace up imp-dev1-7'],
  ]);
});

test('#setupSlot builds the namespace again only when it is missing', async () => {
  const ctx = await setupTest();

  const claim = { slot: 7, impId: 'imp-a', link: ctx.slotLink(7), state: 'open' as const };

  const first = await ctx.network.setupSlot(claim);

  await ctx.network.setupSlot(claim);

  ctx.present.clear();

  const third = await ctx.network.setupSlot(claim);
  const rows = await listSlotLeases(ctx.db);

  expect([third, rows, ctx.events]).toStrictEqual([
    first,
    [first],
    ['namespace up imp-dev1-7', 'namespace up imp-dev1-7'],
  ]);
});

test('#setupSlot refuses a slot that the lease of another imp holds', async () => {
  const ctx = await setupTest();

  await ctx.network.setupSlot({ slot: 7, impId: 'imp-a', link: ctx.slotLink(7), state: 'open' });

  const refused = ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-b',
    link: ctx.slotLink(7),
    state: 'open',
  });

  expect(refused).rejects.toThrow(/held by the lease of imp imp-a/u);
});

test('#releaseSlot removes the namespace before it runs a drain, then deletes the row', async () => {
  const ctx = await setupTest();

  const drain = buildStubLeaseDrain('broker', () => {
    ctx.events.push('drain broker');

    return Promise.resolve();
  });

  const lease = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'open',
  });

  ctx.network.registerDrain(drain);

  await ctx.network.releaseSlot(lease);

  const rows = await listSlotLeases(ctx.db);

  expect([ctx.events.slice(1), rows]).toStrictEqual([
    ['namespace down imp-dev1-7', 'drain broker'],
    [],
  ]);
});

test('#ensureSlots builds the namespace of a lease that a restart took, though its imp sleeps', async () => {
  const ctx = await setupTest();

  await ctx.network.setupSlot({ slot: 7, impId: 'imp-a', link: ctx.slotLink(7), state: 'open' });

  ctx.present.clear();

  await ctx.startNetwork().ensureSlots();

  expect(ctx.events).toStrictEqual(['namespace up imp-dev1-7', 'namespace up imp-dev1-7']);
});

test('#setupSlot moves the host-tap lease of an imp to a namespace with its stored link and no drain', async () => {
  const ctx = await setupTest();

  const drain = buildStubLeaseDrain('egress');

  const old = await ctx.hostTapNetwork.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: { ...ctx.slotLink(7), gatewayMac: '06:01:aa:bb:cc:dd' },
    state: 'open',
  });

  ctx.hostTapNetwork.registerDrain(drain);
  ctx.network.registerDrain(drain);

  ctx.events.length = 0;

  const moved = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'open',
  });

  const rows = await listSlotLeases(ctx.db);

  expect([moved, rows, drain.calls, ctx.events]).toStrictEqual([
    {
      ...old,
      attachment: { kind: 'netns', netns: 'imp-dev1-7', tap: 'tap0', hostIf: 'imp7' },
    },
    [
      {
        ...old,
        attachment: { kind: 'netns', netns: 'imp-dev1-7', tap: 'tap0', hostIf: 'imp7' },
      },
    ],
    0,
    ['namespace up imp-dev1-7'],
  ]);
});

test('#setupSlot builds the moved namespace from the stored link', async () => {
  const ctx = await setupTest();

  await ctx.hostTapNetwork.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: { ...ctx.slotLink(7), ip: '10.66.0.30/30' },
    state: 'open',
  });

  await ctx.network.setupSlot({ slot: 7, impId: 'imp-a', link: ctx.slotLink(7), state: 'open' });

  expect(ctx.ruleSetups).toStrictEqual(['imp-dev1-7 10.66.0.30 10.66.0.30/30']);
});

test('#setupSlot writes nothing on a second wake after the move', async () => {
  const ctx = await setupTest();

  await ctx.hostTapNetwork.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'open',
  });

  const claim = { slot: 7, impId: 'imp-a', link: ctx.slotLink(7), state: 'open' as const };

  await ctx.network.setupSlot(claim);

  ctx.events.length = 0;

  const rowsBefore = await listSlotLeases(ctx.db);

  await ctx.network.setupSlot(claim);

  const rowsAfter = await listSlotLeases(ctx.db);

  expect([ctx.events, rowsAfter]).toStrictEqual([[], rowsBefore]);
});

test('#releaseSlot removes the tap of a lease that is still a host tap', async () => {
  const ctx = await setupTest();

  const lease = await ctx.hostTapNetwork.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'open',
  });

  ctx.events.length = 0;

  await ctx.network.releaseSlot(lease);

  expect(ctx.events).toStrictEqual(['tap down imp7']);
});
