import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import { readImpByName } from '../../../platform/db/list-imps';
import type { ImpDatabase } from '../../../platform/db/open-database';
import { readBrokenInvariants } from '../../../test-utils/imps/read-broken-invariants';
import { buildOperationKiller } from '../../../test-utils/platform/build-operation-killer';

// an impd that boots from the kernel alone, with one stopped imp
async function setupTest(wrapDatabase: (db: ImpDatabase) => ImpDatabase) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    env: { IMP_BOOT_TEMPLATES: 'false', IMP_GUEST_NETNS: 'true' },
    wrapDatabase,
  });

  await harness.createTestImage('ubuntu');

  await createReadyImp(harness.client, { name: 'dev' });

  await harness.client.imps.stop({ name: 'dev' });

  return harness;
}

// The kernel's boot of a stopped imp makes 8 operation writes. One falls between each two driver
// calls of its steps, so a cut on each side of every write is a cut on each side of every call.
test.each([
  { moment: 'before-commit', stop: 1 },
  { moment: 'before-commit', stop: 2 },
  { moment: 'before-commit', stop: 3 },
  { moment: 'before-commit', stop: 4 },
  { moment: 'before-commit', stop: 5 },
  { moment: 'before-commit', stop: 6 },
  { moment: 'before-commit', stop: 7 },
  { moment: 'before-commit', stop: 8 },
  { moment: 'after-commit', stop: 1 },
  { moment: 'after-commit', stop: 2 },
  { moment: 'after-commit', stop: 3 },
  { moment: 'after-commit', stop: 4 },
  { moment: 'after-commit', stop: 5 },
  { moment: 'after-commit', stop: 6 },
  { moment: 'after-commit', stop: 7 },
  { moment: 'after-commit', stop: 8 },
] as const)(
  'it leaves a stopped imp stopped with no VM when impd dies in write $stop $moment of its start, and the next start boots it once',
  async (row) => {
    const baseline = buildOperationKiller({
      stopAt: Number.MAX_SAFE_INTEGER,
      moment: 'after-commit',
    });

    await setupTest(baseline.wrap);

    const killer = buildOperationKiller({
      stopAt: baseline.countWrites() + row.stop,
      moment: row.moment,
    });

    const ctx = await setupTest(killer.wrap);

    ignoreRejection(
      ctx.client.imps.start({ name: 'dev' }),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    await ctx.restartImpd();
    await ctx.imps.waitForLifecycle();

    const settled = await readImpByName(ctx.db, 'dev');

    expect({
      state: settled?.state,
      vmID: settled?.vmId,
      error: settled?.error,
      vms: ctx.fake.alive.size,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ state: 'stopped', vmID: null, error: null, vms: 0, broken: [] });

    const bootsBeforeStart = ctx.fake.boots.length;

    await ctx.client.imps.start({ name: 'dev' });

    const started = await readImpByName(ctx.db, 'dev');

    expect({
      state: started?.state,
      boots: ctx.fake.boots.length - bootsBeforeStart,
      vms: ctx.fake.alive.size,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ state: 'running', boots: 1, vms: 1, broken: [] });
  },
);

test.each([
  { moment: 'before-commit', state: 'stopped', vms: 0 },
  { moment: 'after-commit', state: 'running', vms: 1 },
] as const)(
  'it leaves the imp $state with $vms VMs when impd dies $moment of the one write to its row in a cold start',
  async (row) => {
    const baseline = buildOperationKiller({
      stopAt: Number.MAX_SAFE_INTEGER,
      moment: 'after-commit',
      table: 'imps',
    });

    await setupTest(baseline.wrap);

    const killer = buildOperationKiller({
      stopAt: baseline.countWrites() + 1,
      moment: row.moment,
      table: 'imps',
    });

    const ctx = await setupTest(killer.wrap);

    ignoreRejection(
      ctx.client.imps.start({ name: 'dev' }),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    await ctx.restartImpd();
    await ctx.imps.waitForLifecycle();

    const settled = await readImpByName(ctx.db, 'dev');

    expect({
      state: settled?.state,
      vms: ctx.fake.alive.size,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ state: row.state, vms: row.vms, broken: [] });
  },
);

// A start after the subnet changed writes the imp's row 3 times, the address before the boot and
// `running` last, and puts one lease in place of the old one.
test.each([
  { table: 'imps', moment: 'before-commit', stop: 1, state: 'stopped', vms: 0 },
  { table: 'imps', moment: 'before-commit', stop: 2, state: 'stopped', vms: 0 },
  { table: 'imps', moment: 'before-commit', stop: 3, state: 'stopped', vms: 0 },
  { table: 'imps', moment: 'after-commit', stop: 1, state: 'stopped', vms: 0 },
  { table: 'imps', moment: 'after-commit', stop: 2, state: 'stopped', vms: 0 },
  { table: 'imps', moment: 'after-commit', stop: 3, state: 'running', vms: 1 },
  { table: 'slot_leases', moment: 'before-commit', stop: 1, state: 'stopped', vms: 0 },
  { table: 'slot_leases', moment: 'after-commit', stop: 1, state: 'stopped', vms: 0 },
] as const)(
  'it leaves the imp $state with $vms VMs when impd dies $moment of write $stop to $table in a start on a new subnet, and a start then runs it there',
  async (row) => {
    const baseline = buildOperationKiller({
      stopAt: Number.MAX_SAFE_INTEGER,
      moment: 'after-commit',
      table: row.table,
    });

    await setupTest(baseline.wrap);

    const killer = buildOperationKiller({
      stopAt: baseline.countWrites() + row.stop,
      moment: row.moment,
      table: row.table,
    });

    const ctx = await setupTest(killer.wrap);

    await ctx.restartImpd(undefined, { env: { IMP_SUBNET: '10.70.0.0/16' } });
    await ctx.imps.waitForLifecycle();

    ignoreRejection(
      ctx.client.imps.start({ name: 'dev' }),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    await ctx.restartImpd();
    await ctx.imps.waitForLifecycle();

    const settled = await readImpByName(ctx.db, 'dev');

    expect({
      state: settled?.state,
      vms: ctx.fake.alive.size,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ state: row.state, vms: row.vms, broken: [] });

    await ctx.client.imps.start({ name: 'dev' });

    const started = await readImpByName(ctx.db, 'dev');

    expect({
      state: started?.state,
      ip: started?.ip,
      vms: ctx.fake.alive.size,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ state: 'running', ip: '10.70.0.2', vms: 1, broken: [] });
  },
);
