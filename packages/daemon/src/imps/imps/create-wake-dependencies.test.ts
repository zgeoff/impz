import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { listSlotLeases } from '../../platform/db/list-slot-leases';
import { writeLeaseAttachment } from '../../platform/db/write-lease-attachment';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, { env: { IMP_GUEST_NETNS: 'true' } });

  await ctx.createTestImage('ubuntu');

  // an imp that last ran with namespaces off holds a host tap
  const moveLeaseToHostTap = async (slot: number): Promise<void> => {
    const [lease] = await listSlotLeases(ctx.db);

    invariant(lease, 'the imp holds a lease');

    await writeLeaseAttachment(ctx.db, lease.leaseId, {
      kind: 'host-tap',
      tap: `imp${String(slot)}`,
    });
  };

  return { ...ctx, moveLeaseToHostTap };
}

test('#prepareNetwork moves the host-tap lease of a sleeping imp to a namespace with its stored link', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await ctx.imps.sleepImp('dev');

  // an imp that last ran with namespaces off
  await ctx.moveLeaseToHostTap(imp.slot);

  const [before] = await listSlotLeases(ctx.db);

  invariant(before, 'the imp holds a lease');

  await ctx.imps.wakeImp('dev');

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

test('#prepareNetwork sets the slot up on the migration wake only, and a later wake leaves a lost namespace alone', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await ctx.imps.sleepImp('dev');
  await ctx.moveLeaseToHostTap(imp.slot);

  ctx.netnsBuilt.length = 0;

  await ctx.imps.wakeImp('dev');
  await ctx.imps.sleepImp('dev');

  ctx.netnsPresent.clear();

  await ctx.imps.wakeImp('dev');

  expect(ctx.netnsBuilt).toHaveLength(1);
});

test('#prepareNetwork keeps the egress chain of an imp with a non-default policy across the move', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await ctx.imps.sleepImp('dev');
  await ctx.moveLeaseToHostTap(imp.slot);
  await ctx.imps.wakeImp('dev');

  const ruleset = ctx.nftScripts.at(-1) ?? '';

  expect(ruleset).toContain(`"imp${String(imp.slot)}" : jump slot${String(imp.slot)}`);
});

test('#prepareNetwork moves the host-tap lease of a stopped imp to a namespace on its cold boot', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await ctx.imps.stopImp('dev');
  await ctx.moveLeaseToHostTap(imp.slot);
  await ctx.imps.startImp('dev');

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
  await ctx.imps.sleepImp('dev');

  ctx.netnsPresent.clear();

  ctx.netnsBuilt.length = 0;

  await ctx.restartImpd();

  expect(ctx.netnsBuilt).toStrictEqual([`imp-${ctx.config.guestNetns?.instance}-0`]);
});

test('it rebuilds the namespace of an imp before the wake that a restart cut reaches the VM runner', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await ctx.imps.sleepImp('dev');

  // the first impd stops in the middle of the wake
  ctx.fake.queue('wake', 'hang');

  // the stopped impd never answers this call
  void ctx.imps.wakeImp('dev');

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
