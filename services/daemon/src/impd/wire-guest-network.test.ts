import { expect, test } from 'bun:test';
import { ignoreRejection } from '@zgeoff/std';
import type { SlotLease } from '../core/drivers/network/slot-lease';
import { listSlotLeases } from '../core/life/leases/list-slot-leases';
import { buildHostTapLink } from '../host-net/leases/build-host-tap-link';
import { parsePrefix64 } from '../host-net/net/derive-guest-ip6';
import { deriveSlotAddress, parseSubnet } from '../host-net/net/derive-slot-address';
import type { NetnsDevices } from '../host-net/net/netns-devices';
import type { TapDevices } from '../host-net/net/tap-devices';
import type { ImpDatabase } from '../platform/db/open-database';
import { buildCommitGate } from '../test-utils/platform/build-commit-gate';
import { createTestBackground } from '../test-utils/platform/create-test-background';
import { createTestDatabase } from '../test-utils/platform/create-test-database';
import { wireGuestNetwork } from './wire-guest-network';

async function setupTest(wrapDatabase: (db: ImpDatabase) => ImpDatabase = (db) => db) {
  const database = await createTestDatabase();

  const plan = {
    subnet: parseSubnet('10.66.0.0/16'),
    portBase: 20_000,
    prefix6: parsePrefix64('fd00:1::/64'),
  };

  const events: string[] = [];

  const present = new Set<string>();

  const ruleSetups: string[] = [];
  const builtStates: string[] = [];
  const failBuilds = { count: 0 };

  // a process that dies once the next ruleset loads: the write that loaded it never returns
  const rulesetStop = { isArmed: false, reached: Promise.withResolvers<void>() };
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
      if (failBuilds.count > 0) {
        failBuilds.count -= 1;

        return Promise.reject(new Error('the build was cut'));
      }

      events.push(`namespace up ${request.netns}`);
      ruleSetups.push(`${request.netns} ${request.outsideIp} ${request.link.ip}`);

      const rules = request.isOpen ? 'open' : 'claiming';

      builtStates.push(rules);
      present.add(request.netns);

      return Promise.resolve();
    },
    setupStandalone: () => Promise.resolve(),
    removeNamespace: (netns) => {
      events.push(`namespace down ${netns}`);
      present.delete(netns);

      return Promise.resolve();
    },
    probeNamespace: (request) => Promise.resolve(present.has(request.netns)),
    writeRuleset: (request) => {
      const rules = request.isOpen ? 'open' : 'claiming';

      events.push(`ruleset ${request.netns} ${rules}`);

      if (rulesetStop.isArmed) {
        rulesetStop.isArmed = false;

        rulesetStop.reached.resolve();

        return new Promise<void>(() => {});
      }

      return Promise.resolve();
    },
  };

  const findAddress = (slot: number) => deriveSlotAddress(slot, plan);

  const mintLeaseId = () => {
    leaseCount += 1;

    return `lease-${String(leaseCount)}`;
  };

  const shared = {
    db: wrapDatabase(database.db),
    taps,
    findAddress,
    isJailed: false,
    background: createTestBackground(),
    runAfterSlotFreed: (lease: SlotLease) => {
      events.push(`slot ${String(lease.slot)} freed`);

      return Promise.resolve([]);
    },
    mintLeaseId,
  };

  return {
    db: database.db,
    events,
    present,
    ruleSetups,
    builtStates,
    failBuilds,

    // resolves when the process has died, right after the next ruleset loaded
    stopAfterNextRuleset: () => {
      rulesetStop.isArmed = true;

      return rulesetStop.reached.promise;
    },
    network: wireGuestNetwork({
      ...shared,
      namespace: {
        devices,
        instance: 'dev1',
        ports: { broker: 7000, resolver: 7053, hostTcp: [] },
      },
    }),
    startNetwork: () =>
      wireGuestNetwork({
        ...shared,
        namespace: {
          devices,
          instance: 'dev1',
          ports: { broker: 7000, resolver: 7053, hostTcp: [] },
        },
      }),
    hostTapNetwork: wireGuestNetwork({ ...shared, namespace: null }),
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

test('#findLease returns an open netns lease by its IPv6 outside address', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'open',
  });

  expect(ctx.network.findLease({ outsideIp: 'fd00:1::a42:1e' })).toStrictEqual(lease);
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
    ['namespace up imp-dev1-7', 'ruleset imp-dev1-7 open', 'namespace up imp-dev1-7'],
  ]);
});

test('#setupSlot leaves no lease behind when the build of a new lease fails, so a retry builds it', async () => {
  const ctx = await setupTest();

  ctx.failBuilds.count = 1;

  const claim = { slot: 7, impId: 'imp-a', link: ctx.slotLink(7), state: 'open' as const };

  await ctx.network.setupSlot(claim).catch(() => {});

  const rowsAfterFailure = await listSlotLeases(ctx.db);

  await ctx.network.setupSlot(claim);

  expect([
    rowsAfterFailure,
    ctx.present.has('imp-dev1-7'),
    ctx.network.findLease({ slot: 7 }),
  ]).toStrictEqual([[], true, expect.objectContaining({ slot: 7, state: 'open' })]);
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

  await expect(refused).rejects.toThrow(/held by the lease of imp imp-a/u);
});

test('#releaseSlot removes the namespace before it says that the slot is freed, then deletes the row', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'open',
  });

  await ctx.network.releaseSlot(lease);

  const rows = await listSlotLeases(ctx.db);

  expect([ctx.events.slice(1), rows]).toStrictEqual([
    ['namespace down imp-dev1-7', 'slot 7 freed'],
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

test('#setupSlot moves the host-tap lease of an imp to a namespace with its stored link, and frees no slot', async () => {
  const ctx = await setupTest();

  const old = await ctx.hostTapNetwork.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: { ...ctx.slotLink(7), gatewayMac: '06:01:aa:bb:cc:dd' },
    state: 'open',
  });

  ctx.events.length = 0;

  const moved = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'open',
  });

  const rows = await listSlotLeases(ctx.db);

  expect([moved, rows, ctx.events]).toStrictEqual([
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

test('#setupSlot writes no row on a second wake after the move, and loads the open ruleset again', async () => {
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

  expect([ctx.events, rowsAfter]).toStrictEqual([['ruleset imp-dev1-7 open'], rowsBefore]);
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

  expect(ctx.events).toStrictEqual(['tap down imp7', 'slot 7 freed']);
});

test('#setupSlot of two concurrent calls for one imp builds its namespace once', async () => {
  const ctx = await setupTest();

  const claim = { slot: 7, impId: 'imp-a', link: ctx.slotLink(7), state: 'open' as const };

  const [first, second] = await Promise.all([
    ctx.network.setupSlot(claim),
    ctx.network.setupSlot(claim),
  ]);

  expect([second, ctx.events]).toStrictEqual([
    first,
    ['namespace up imp-dev1-7', 'ruleset imp-dev1-7 open'],
  ]);
});

test('#releaseSlot of a lease during its setup leaves no open lease behind', async () => {
  const ctx = await setupTest();

  const claim = { slot: 7, impId: 'imp-a', link: ctx.slotLink(7), state: 'open' as const };

  const lease = await ctx.network.setupSlot(claim);

  ctx.present.clear();

  const rebuilding = ctx.network.setupSlot(claim);
  const releasing = ctx.network.releaseSlot(lease);

  await Promise.all([rebuilding, releasing]);

  expect([ctx.network.findLease({ slot: 7 }), await listSlotLeases(ctx.db)]).toStrictEqual([
    null,
    [],
  ]);
});

test('#setupSlot keeps the netns lease of a move that a failed build cut, and a retry builds it', async () => {
  const ctx = await setupTest();

  await ctx.hostTapNetwork.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'open',
  });

  ctx.failBuilds.count = 1;

  const claim = { slot: 7, impId: 'imp-a', link: ctx.slotLink(7), state: 'open' as const };

  await ctx.network.setupSlot(claim).catch(() => {});

  const [row] = await listSlotLeases(ctx.db);

  await ctx.network.setupSlot(claim);

  expect([row?.attachment.kind, ctx.present.has('imp-dev1-7')]).toStrictEqual(['netns', true]);
});

test('#setupSlot builds a claiming namespace closed, and #openLease loads the open ruleset', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'claiming',
  });

  await ctx.network.openLease(lease);

  expect([ctx.builtStates, ctx.events]).toStrictEqual([
    ['claiming'],
    ['namespace up imp-dev1-7', 'ruleset imp-dev1-7 open'],
  ]);
});

test.each([['10.66.0.30'], ['::ffff:10.66.0.30'], ['fd00:1::a42:1e']])(
  '#findLease returns no lease for %s while the lease of that address is claiming',
  async (outsideIp) => {
    const ctx = await setupTest();

    await ctx.network.setupSlot({
      slot: 7,
      impId: 'imp-a',
      link: ctx.slotLink(7),
      state: 'claiming',
    });

    expect(ctx.network.findLease({ outsideIp })).toBeNull();
  },
);

test('#openLease throws for a lease that is gone', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'claiming',
  });

  await ctx.network.releaseSlot(lease);

  await expect(ctx.network.openLease(lease)).rejects.toThrow('is gone');
});

test('#openLease opens a lease once when two calls come at once', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'claiming',
  });

  ctx.events.length = 0;

  await Promise.all([ctx.network.openLease(lease), ctx.network.openLease(lease)]);

  expect([ctx.events, ctx.network.findLease({ slot: 7 })?.state]).toStrictEqual([
    ['ruleset imp-dev1-7 open'],
    'open',
  ]);
});

test('#openLease does nothing for a lease that is open already', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'open',
  });

  ctx.events.length = 0;

  await ctx.network.openLease(lease);

  expect(ctx.events).toStrictEqual([]);
});

test('#closeLease writes the row before it loads the closed ruleset, so a stop between them leaves a claiming row behind an open ruleset that a start loads closed', async () => {
  // the gate comes first, so its release runs before the database closes
  const gate = buildCommitGate('slot_leases');

  const ctx = await setupTest(gate.wrap);

  const lease = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'open',
  });

  ctx.events.length = 0;

  ignoreRejection(
    ctx.network.closeLease(lease),
    'the test cuts this call at its gate, and reads what the next network finds',
  );

  await gate.reached;

  const [stoppedRow] = await listSlotLeases(ctx.db);

  const eventsAtStop = [...ctx.events];

  await ctx.startNetwork().ensureSlots();

  expect([stoppedRow?.state, eventsAtStop, ctx.events]).toStrictEqual([
    'claiming',
    [],
    ['ruleset imp-dev1-7 claiming'],
  ]);
});

test('#openLease throws, and leaves the row claiming and the lease unfound, when the write of its row fails', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'claiming',
  });

  ctx.db.sqlite.run(
    `CREATE TRIGGER refuse_open BEFORE UPDATE ON slot_leases
     WHEN NEW.state = 'open' BEGIN SELECT RAISE(ABORT, 'the row write failed'); END`,
  );

  const [opened] = await Promise.allSettled([ctx.network.openLease(lease)]);
  const [row] = await listSlotLeases(ctx.db);

  expect({ opened, row: row?.state, found: ctx.network.findLease({ slot: 7 }) }).toMatchObject({
    opened: { status: 'rejected', reason: { message: expect.stringContaining('row write') } },
    row: 'claiming',
    found: null,
  });
});

test('#setupSlot loads the closed ruleset into a claiming lease that a failed row write of #openLease left behind the open one', async () => {
  const ctx = await setupTest();

  const claim = { slot: 7, impId: 'imp-a', link: ctx.slotLink(7), state: 'claiming' as const };

  const lease = await ctx.network.setupSlot(claim);

  ctx.db.sqlite.run(
    `CREATE TRIGGER refuse_open BEFORE UPDATE ON slot_leases
     WHEN NEW.state = 'open' BEGIN SELECT RAISE(ABORT, 'the row write failed'); END`,
  );

  await Promise.allSettled([ctx.network.openLease(lease)]);

  ctx.events.length = 0;

  const reused = await ctx.network.setupSlot(claim);

  expect([reused.state, ctx.events]).toStrictEqual(['claiming', ['ruleset imp-dev1-7 claiming']]);
});

test('#openLease called again after a restart opens a lease that a stop between its open ruleset and its row left claiming', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'claiming',
  });

  const stopped = ctx.stopAfterNextRuleset();

  ignoreRejection(
    ctx.network.openLease(lease),
    'the test cuts this call at its gate, and reads what the next network finds',
  );

  await stopped;

  const [rowAtStop] = await listSlotLeases(ctx.db);

  ctx.events.length = 0;

  const restarted = ctx.startNetwork();

  await restarted.ensureSlots();

  const startupEvents = [...ctx.events];

  await restarted.openLease(lease);

  const [row] = await listSlotLeases(ctx.db);

  expect({
    rowAtStop: rowAtStop?.state,
    startupEvents,
    row: row?.state,
    events: ctx.events,
    found: restarted.findLease({ slot: 7 })?.state,
  }).toStrictEqual({
    rowAtStop: 'claiming',
    startupEvents: ['ruleset imp-dev1-7 claiming'],
    row: 'open',
    events: ['ruleset imp-dev1-7 claiming', 'ruleset imp-dev1-7 open'],
    found: 'open',
  });
});

test('#closeLease shuts an open lease: its row is claiming, its ruleset closed, and findLease returns nothing', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'claiming',
  });

  await ctx.network.openLease(lease);

  ctx.events.length = 0;

  await ctx.network.closeLease(lease);

  const [row] = await listSlotLeases(ctx.db);

  expect([row?.state, ctx.events, ctx.network.findLease({ slot: 7 })]).toStrictEqual([
    'claiming',
    ['ruleset imp-dev1-7 claiming'],
    null,
  ]);
});

test('#closeLease loads the closed ruleset into a claiming lease whose table a failed open left open', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'claiming',
  });

  ctx.events.length = 0;

  await ctx.network.closeLease(lease);

  const [row] = await listSlotLeases(ctx.db);

  expect([row?.state, ctx.events]).toStrictEqual(['claiming', ['ruleset imp-dev1-7 claiming']]);
});

test('#closeLease does nothing for a lease that is gone', async () => {
  const ctx = await setupTest();

  const lease = await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'claiming',
  });

  await ctx.network.releaseSlot(lease);

  ctx.events.length = 0;

  await ctx.network.closeLease(lease);

  expect(ctx.events).toStrictEqual([]);
});

test('#ensureSlots loads the closed ruleset for a claiming lease and the open one for an open lease, into namespaces that stand', async () => {
  const ctx = await setupTest();

  await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'claiming',
  });

  await ctx.network.setupSlot({ slot: 8, impId: 'imp-b', link: ctx.slotLink(8), state: 'open' });

  ctx.events.length = 0;

  await ctx.startNetwork().ensureSlots();

  expect(ctx.events).toStrictEqual(['ruleset imp-dev1-7 claiming', 'ruleset imp-dev1-8 open']);
});

test('#setupSlot loads the closed ruleset again for a claiming lease that it reuses', async () => {
  const ctx = await setupTest();

  const claim = { slot: 7, impId: 'imp-a', link: ctx.slotLink(7), state: 'claiming' as const };

  await ctx.network.setupSlot(claim);

  ctx.events.length = 0;

  await ctx.network.setupSlot(claim);

  expect(ctx.events).toStrictEqual(['ruleset imp-dev1-7 claiming']);
});

test('#setupSlot refuses an open claim over a claiming lease', async () => {
  const ctx = await setupTest();

  await ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'claiming',
  });

  const refused = ctx.network.setupSlot({
    slot: 7,
    impId: 'imp-a',
    link: ctx.slotLink(7),
    state: 'open',
  });

  await expect(refused).rejects.toThrow('is claiming, and the claim asks for open');
});

test('#releaseSlot removes the current namespace when the caller still holds the original host tap lease', async () => {
  const ctx = await setupTest();

  const claim = { slot: 7, impId: 'imp-a', link: ctx.slotLink(7), state: 'open' as const };

  const tap = await ctx.hostTapNetwork.setupSlot(claim);

  await ctx.network.setupSlot(claim);

  ctx.events.length = 0;

  await ctx.network.releaseSlot(tap);

  expect(ctx.events).toStrictEqual(['namespace down imp-dev1-7', 'slot 7 freed']);
});

test('#removeStrayTap leaves the host end of a leased namespace in place', async () => {
  const ctx = await setupTest();

  await ctx.network.setupSlot({ slot: 7, impId: 'birch', link: ctx.slotLink(7), state: 'open' });

  ctx.events.length = 0;

  await ctx.network.removeStrayTap(7);

  expect(ctx.events).toStrictEqual([]);
});

test('#ensureSlots rebuilds a missing namespace with the guest link saved before migration', async () => {
  const ctx = await setupTest();

  const claim = { slot: 7, impId: 'ash', link: ctx.slotLink(3), state: 'open' as const };

  await ctx.hostTapNetwork.setupSlot(claim);
  await ctx.network.setupSlot({ ...claim, link: ctx.slotLink(7) });

  ctx.present.clear();

  ctx.ruleSetups.length = 0;

  await ctx.startNetwork().ensureSlots();

  expect(ctx.ruleSetups).toStrictEqual(['imp-dev1-7 10.66.0.30 10.66.0.14/30']);
});
