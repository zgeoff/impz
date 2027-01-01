import { expect, onTestFinished, test } from 'bun:test';
import { readOperationsOfKind } from '@impz/durable';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { listSlotLeases } from '../../core/life/leases/list-slot-leases';
import { readGuestLink } from '../../core/life/leases/read-guest-link';
import { writeGuestLink } from '../../core/life/leases/write-guest-link';
import { writeLeaseAttachment } from '../../core/life/leases/write-lease-attachment';
import { BOOT_KIND } from '../../core/life/start/boot-params';
import { readImpByName } from '../../platform/db/list-imps';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, { env: { IMP_GUEST_NETNS: 'true' } });

  await ctx.createTestImage('ubuntu');

  // an imp that last ran with namespaces off holds a host tap
  const moveLeaseToHostTap = async (slot: number): Promise<void> => {
    const [lease] = await listSlotLeases(ctx.db);

    invariant(lease, 'the imp holds a lease');

    if (lease.attachment.kind === 'netns') {
      ctx.netnsPresent.delete(lease.attachment.netns);
    }

    await writeLeaseAttachment(ctx.db, lease.leaseId, {
      kind: 'host-tap',
      tap: `imp${String(slot)}`,
    });
  };

  return { ...ctx, moveLeaseToHostTap };
}

test('#setUpWakeLease moves the host-tap lease of a sleeping imp to a namespace with its stored link', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  // an imp that last ran with namespaces off
  await ctx.moveLeaseToHostTap(imp.slot);

  const [before] = await listSlotLeases(ctx.db);

  invariant(before, 'the imp holds a lease');

  await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  const leases = await listSlotLeases(ctx.db);

  expect(leases).toStrictEqual([
    {
      ...before,
      attachment: {
        kind: 'netns',
        netns: `imp-${ctx.config.guestNetns?.instance}-${String(imp.slot)}`,
        tap: 'tap0',
        hostIf: `imp${String(imp.slot)}`,
      },
    },
  ]);
});

test('#setUpWakeLease sets the slot up on the migration wake only, and a later wake leaves a lost namespace alone', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });
  await ctx.moveLeaseToHostTap(imp.slot);

  ctx.netnsBuilt.length = 0;

  await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });
  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  ctx.netnsPresent.clear();

  await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  expect(ctx.netnsBuilt).toHaveLength(1);
});

test('#setUpWakeLease keeps the egress chain of an imp with a non-default policy across the move', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });
  await ctx.moveLeaseToHostTap(imp.slot);
  await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  const ruleset = ctx.nftScripts.at(-1) ?? '';

  expect(ruleset).toContain(`"imp${String(imp.slot)}" : jump slot${String(imp.slot)}`);
});

test('#setUpWakeLease moves the host-tap lease of a stopped imp to a namespace on its cold boot', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });
  await ctx.moveLeaseToHostTap(imp.slot);
  await ctx.imps.startImp({ kind: 'name', name: 'dev' });

  const leases = await listSlotLeases(ctx.db);

  expect(leases.map((lease) => lease.attachment)).toStrictEqual([
    {
      kind: 'netns',
      netns: `imp-${ctx.config.guestNetns?.instance}-${String(imp.slot)}`,
      tap: 'tap0',
      hostIf: `imp${String(imp.slot)}`,
    },
  ]);
});

test('it builds at start the namespace of a sleeping imp that a container restart took', async () => {
  const ctx = await setupTest();

  await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });
  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  ctx.netnsPresent.clear();

  ctx.netnsBuilt.length = 0;

  await ctx.restartImpd();

  expect(ctx.netnsBuilt).toStrictEqual([`imp-${ctx.config.guestNetns?.instance}-0`]);
});

test('it rebuilds the namespace of an imp before the wake that a restart cut reaches the VM runner', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  // the first impd stops in the middle of the wake
  ctx.fake.queue('wake', 'hang');

  // the stopped impd never answers this call
  ignoreRejection(
    ctx.imps.wakeImp({ kind: 'name', name: 'dev' }),
    'the test replaces impd during this call, and reads what the next impd finds',
  );

  await waitFor(() => {
    expect(ctx.fake.countHungCalls()).toBe(1);
  });

  ctx.netnsPresent.clear();

  const gate = ctx.fake.hold('guestResume');
  const restarted = ctx.restartImpd();

  await gate.reached;

  const presentAtWake = [...ctx.netnsPresent];

  gate.release();

  await restarted;

  expect(presentAtWake).toStrictEqual([
    `imp-${ctx.config.guestNetns?.instance}-${String(imp.slot)}`,
  ]);
});

test('#runAdmittedBoot gives a new imp the fixed inside link, and stores it with its lease', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  const link = {
    ip: '10.0.0.2/30',
    gateway: '10.0.0.1',
    mac: '06:00:0a:00:00:02',
    gatewayMac: '06:00:0a:00:00:01',
    ip6: null,
    gateway6: null,
  };

  const leases = await listSlotLeases(ctx.db);
  const stored = await readGuestLink(ctx.db, imp.id);

  expect(ctx.fake.bootPlans.map((plan) => plan.link)).toStrictEqual([link]);
  expect(leases.map((lease) => lease.link)).toStrictEqual([link]);
  expect(stored).toStrictEqual(link);
});

test('#runAdmittedBoot replaces the lease of a stopped imp that holds an old link with one on the fixed link', async () => {
  const ctx = await setupTest();

  // an imp that last ran with namespaces off
  const off = await ctx.restartImpd(undefined, { env: { IMP_GUEST_NETNS: 'false' } });

  await off.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });
  await off.imps.stopImp({ kind: 'name', name: 'dev' });

  const [old] = await listSlotLeases(ctx.db);

  invariant(old?.attachment.kind === 'host-tap', 'the imp holds a host-tap lease');

  const on = await ctx.restartImpd(undefined, { env: { IMP_GUEST_NETNS: 'true' } });

  await on.imps.startImp({ kind: 'name', name: 'dev' });

  const [replaced] = await listSlotLeases(ctx.db);

  expect(replaced?.leaseId).not.toBe(old.leaseId);
  expect(replaced?.attachment.kind).toBe('netns');
  expect(ctx.fake.bootPlans.at(-1)?.link).toStrictEqual(replaced?.link);
  expect(replaced?.link).not.toStrictEqual(old.link);
});

test('#runAdmittedBoot keeps the lease of a stopped imp that already holds the fixed link', async () => {
  const ctx = await setupTest();

  await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });
  await ctx.imps.stopImp({ kind: 'name', name: 'dev' });

  const before = await listSlotLeases(ctx.db);

  await ctx.imps.startImp({ kind: 'name', name: 'dev' });

  const after = await listSlotLeases(ctx.db);

  expect(after).toStrictEqual(before);
});

test('#setUpWakeLease sets an imp with no lease up with the link that its row stores', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  const [lease] = await listSlotLeases(ctx.db);

  invariant(lease, 'the imp holds a lease');

  const stored = { ...lease.link, ip: '10.66.0.6/30', gateway: '10.66.0.5' };

  await ctx.imps.guestNetwork.releaseSlot(lease);

  await writeGuestLink(ctx.db, imp.id, stored);

  await ctx.imps.wakeImp({ kind: 'name', name: 'dev' });

  const woken = await listSlotLeases(ctx.db);

  expect(woken.map((wokenLease) => wokenLease.link)).toStrictEqual([stored]);
});

test('#setUpWakeLease moves the lease and the row of a sleeping imp to the slot’s address after a restart onto a new IPv4 subnet, and keeps its memory', async () => {
  const ctx = await setupTest();

  await ctx.imps.createImp({ name: 'dev', policy: { mode: 'open', allow: [] } });
  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  // the context's spread kept the old impd's services, so the wake goes to the new one
  const restarted = await ctx.restartImpd(undefined, { env: { IMP_SUBNET: '10.77.0.0/16' } });

  const boots = ctx.fake.bootPlans.length;

  await restarted.imps.wakeImp({ kind: 'name', name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');
  const leases = await listSlotLeases(ctx.db);

  const plan = ctx.netnsPlans.at(-1);
  const host = ctx.nftScripts.at(-1) ?? '';

  expect({
    newBoots: ctx.fake.bootPlans.length - boots,
    ip: imp?.ip,
    leaseIps: leases.map((lease) => lease.outsideIp),
    namespace: { outsideIp: plan?.outsideIp, link: plan?.link.ip },
    host: /chain slot0 \{\n\s+(?<ip4>.+)\n/v.exec(host)?.[1],
  }).toStrictEqual({
    newBoots: 0,
    ip: '10.77.0.2',
    leaseIps: ['10.77.0.2'],
    namespace: { outsideIp: '10.77.0.2', link: '10.0.0.2/30' },
    host: 'ip saddr != 10.77.0.2 drop',
  });
});

test('#runAdmittedBoot boots a stopped imp on the lease that replaced its old one', async () => {
  const ctx = await setupTest();

  // an imp that last ran with namespaces off
  const off = await ctx.restartImpd(undefined, { env: { IMP_GUEST_NETNS: 'false' } });

  await off.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });
  await off.imps.stopImp({ kind: 'name', name: 'dev' });

  const on = await ctx.restartImpd(undefined, { env: { IMP_GUEST_NETNS: 'true' } });

  await on.imps.startImp({ kind: 'name', name: 'dev' });

  const [replaced] = await listSlotLeases(ctx.db);
  const boots = await readOperationsOfKind(ctx.db, BOOT_KIND);

  const [launched] = [...ctx.fake.attachments.values()].slice(-1);

  invariant(replaced?.attachment.kind === 'netns');

  expect({ leaseIds: boots.map((boot) => boot.params).slice(-1), launched }).toStrictEqual({
    leaseIds: [expect.objectContaining({ leaseId: replaced.leaseId })],
    launched: { netns: replaced.attachment.netns, tap: replaced.attachment.tap },
  });
});

test('#wakeImp boots the fallback on the lease that its own setup replaced the kept one with', async () => {
  const ctx = await setupTest();

  await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });
  await ctx.imps.sleepImp({ kind: 'name', name: 'dev' });

  const [created] = await listSlotLeases(ctx.db);

  invariant(created, 'the imp holds a lease');

  // a namespace lease on another link: the wake keeps it, and the cold boot that follows replaces it
  const oldLink = { ...created.link, ip: '10.66.0.6/30', gateway: '10.66.0.5' };

  await ctx.imps.guestNetwork.releaseSlot(created);

  const old = await ctx.imps.guestNetwork.setupSlot({
    slot: created.slot,
    impId: created.impId,
    link: oldLink,
    state: 'open',
  });

  // the identity of the host changed, so the sleep memory is unusable and the wake boots fresh
  const restarted = await ctx.restartImpd({ ...ctx.readIdentity(), firecrackerVersion: 'v1.18.0' });

  await restarted.imps.wakeImp({ kind: 'name', name: 'dev' });

  const [replaced] = await listSlotLeases(ctx.db);
  const boots = await readOperationsOfKind(ctx.db, BOOT_KIND);

  const [launched] = [...ctx.fake.attachments.values()].slice(-1);

  invariant(replaced?.attachment.kind === 'netns');

  expect({
    isReplaced: replaced.leaseId !== old.leaseId,
    params: boots.map((boot) => boot.params).slice(-1),
    launched,
  }).toStrictEqual({
    isReplaced: true,
    params: [expect.objectContaining({ leaseId: replaced.leaseId })],
    launched: { netns: replaced.attachment.netns, tap: replaced.attachment.tap },
  });
});

test('#setUpWakeLease retries a failed host tap migration before handing the guest to the VM', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'ash' });

  await ctx.imps.sleepImp({ kind: 'name', name: 'ash' });
  await ctx.moveLeaseToHostTap(imp.slot);

  ctx.netnsBuilt.length = 0;
  ctx.namespaceFailure.isArmed = true;

  const [row] = await listSlotLeases(ctx.db);

  invariant(row);

  await expect(ctx.imps.guestNetwork.setupSlot({ ...row, state: 'open' })).rejects.toThrow(
    /cannot create namespace/v,
  );

  await ctx.imps.wakeImp({ kind: 'name', name: 'ash' });

  expect(ctx.netnsBuilt).toStrictEqual([
    `imp-${ctx.config.guestNetns?.instance}-${String(imp.slot)}`,
  ]);
});

test('#wakeImp retries a failed migration before a fallback boot', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'pine' });

  await ctx.imps.sleepImp({ kind: 'name', name: 'pine' });
  await ctx.moveLeaseToHostTap(imp.slot);

  ctx.netnsBuilt.length = 0;
  ctx.namespaceFailure.isArmed = true;

  await ctx.imps.wakeImp({ kind: 'name', name: 'pine' });

  expect(ctx.netnsBuilt).toStrictEqual([
    `imp-${ctx.config.guestNetns?.instance}-${String(imp.slot)}`,
  ]);
});
