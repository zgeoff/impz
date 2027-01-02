import { expect, onTestFinished, test } from 'bun:test';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { ignoreRejection } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { readBrokenInvariants } from '../../../test-utils/core/read-broken-invariants';
import { buildOperationKiller } from '../../../test-utils/platform/build-operation-killer';
import { buildOperationTrace } from '../../../test-utils/platform/build-operation-trace';
import { buildStatementLog } from '../../../test-utils/platform/build-statement-log';
import { collectWriteTransaction } from '../../../test-utils/platform/collect-write-transaction';
import type { LoggedDatabase } from '../../events/open-imp-database';
import { readImpByName } from '../../rows/list-imps';
import { buildRefused } from '../../tables/refused';
import type { StartHooks, StartPart } from '../hooks/types';
import { readSlotLease } from '../leases/read-slot-lease';
import { writeLeaseState } from '../leases/write-lease-state';

// an impd that boots from the kernel alone, with one stopped imp
async function setupTest(
  wrapDatabase: (db: LoggedDatabase) => LoggedDatabase,
  startParts: readonly StartPart[] = [],
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    env: { IMP_BOOT_TEMPLATES: 'false', IMP_GUEST_NETNS: 'true' },
    boundaries: { startParts },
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
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((stop) => ({
    moment: 'before-commit' as const,
    stop,
    rolledBack: [stop],
  })),
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((stop) => ({
    moment: 'after-commit' as const,
    stop,
    rolledBack: [],
  })),
])(
  'it leaves a stopped imp stopped with no VM when impd dies in write $stop $moment of its start, and the next start boots it once',
  async (row) => {
    const killer = buildOperationKiller({ stopAt: 'unarmed', moment: row.moment });

    const ctx = await setupTest(killer.wrap);

    const trace = buildOperationTrace(ctx.db);

    killer.arm(row.stop);

    ignoreRejection(
      ctx.client.imps.start({ name: 'dev' }),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    const writes = [
      'vm.boot queued',
      'vm.boot running, launch running',
      'launch undo',
      'launch succeeded, configureBoot running',
      'configureBoot succeeded, resume running',
      'resume succeeded, waitForGuest running',
      'waitForGuest succeeded',
      'vm.boot succeeded',
    ];

    expect(trace.read()).toStrictEqual({
      writes: writes.slice(0, row.stop),
      rolledBack: row.rolledBack,
    });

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
    const killer = buildOperationKiller({
      stopAt: 'unarmed',
      moment: row.moment,
      table: 'imps',
    });

    const ctx = await setupTest(killer.wrap);

    const log = buildStatementLog(ctx.db);

    killer.arm(1);

    ignoreRejection(
      ctx.client.imps.start({ name: 'dev' }),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    const transaction = log.statements.slice(log.statements.lastIndexOf('begin'));
    const end = { 'before-commit': 'rollback', 'after-commit': 'commit' };

    expect({
      end: collectWriteTransaction(transaction, 'imps').at(-1),
      vms: ctx.fake.alive.size,
    }).toStrictEqual({ end: end[row.moment], vms: 1 });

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
  { table: 'imps', moment: 'before-commit', stop: 1, state: 'stopped', vms: 0, boots: 1 },
  { table: 'imps', moment: 'before-commit', stop: 2, state: 'stopped', vms: 0, boots: 1 },
  { table: 'imps', moment: 'before-commit', stop: 3, state: 'stopped', vms: 0, boots: 1 },
  { table: 'imps', moment: 'after-commit', stop: 1, state: 'stopped', vms: 0, boots: 1 },
  { table: 'imps', moment: 'after-commit', stop: 2, state: 'stopped', vms: 0, boots: 1 },
  { table: 'imps', moment: 'after-commit', stop: 3, state: 'running', vms: 1, boots: 0 },
  { table: 'slot_leases', moment: 'before-commit', stop: 1, state: 'stopped', vms: 0, boots: 1 },
  { table: 'slot_leases', moment: 'after-commit', stop: 1, state: 'stopped', vms: 0, boots: 1 },
] as const)(
  'it leaves the imp $state with $vms VMs when impd dies $moment of write $stop to $table in a start on a new subnet, and $boots boots then run it there',
  async (row) => {
    const killer = buildOperationKiller({
      stopAt: 'unarmed',
      moment: row.moment,
      table: row.table,
    });

    const ctx = await setupTest(killer.wrap);

    const log = buildStatementLog(ctx.db);

    killer.arm(row.stop);

    await ctx.restartImpd(undefined, { env: { IMP_SUBNET: '10.70.0.0/16' } });
    await ctx.imps.waitForLifecycle();

    ignoreRejection(
      ctx.client.imps.start({ name: 'dev' }),
      'the test replaces impd during this call, and reads what the next impd finds',
    );

    await killer.stopped;

    const transaction = log.statements.slice(log.statements.lastIndexOf('begin'));
    const end = { 'before-commit': 'rollback', 'after-commit': 'commit' };
    const lease = { tables: ['imps', 'slot_leases'], vms: 0 };

    const writes = {
      imps: [{ tables: ['imps'], vms: 0 }, lease, { tables: ['imps'], vms: 1 }],
      slot_leases: [lease],
    };

    const cut = writes[row.table][row.stop - 1];

    invariant(cut);

    expect({
      tables: ['imps', 'slot_leases'].filter(
        (table) => collectWriteTransaction(transaction, table).length > 0,
      ),
      vms: ctx.fake.alive.size,
      end: transaction.at(-1),
    }).toStrictEqual({ ...cut, end: end[row.moment] });

    await ctx.restartImpd();
    await ctx.imps.waitForLifecycle();

    const settled = await readImpByName(ctx.db, 'dev');

    expect({
      state: settled?.state,
      vms: ctx.fake.alive.size,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ state: row.state, vms: row.vms, broken: [] });

    const bootsBeforeStart = ctx.fake.boots.length;

    await ctx.client.imps.start({ name: 'dev' });

    const started = await readImpByName(ctx.db, 'dev');

    expect({
      state: started?.state,
      ip: started?.ip,
      boots: ctx.fake.boots.length - bootsBeforeStart,
      vms: ctx.fake.alive.size,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({ state: 'running', ip: '10.70.0.2', boots: row.boots, vms: 1, broken: [] });
  },
);

test.each([
  {
    how: 'refuses',
    answer: () => Promise.resolve(buildRefused('PRECONDITION_FAILED', 'no traffic for dev')),
    code: 'PRECONDITION_FAILED',
  },
  {
    how: 'throws',
    answer: () => Promise.reject(new Error('down')),
    code: 'SERVICE_UNAVAILABLE',
  },
])(
  'it leaves a stopped imp stopped with no VM and no grant when a part $how at its start, and starts it once the part agrees',
  async (row) => {
    const answers: (() => ReturnType<NonNullable<StartHooks['beforeStart']>>)[] = [];

    const ctx = await setupTest(
      (db) => db,
      [
        {
          name: 'traffic',
          hookCodes: { start: ['PRECONDITION_FAILED'] },
          hooks: { beforeStart: () => answers.shift()?.() ?? Promise.resolve(null) },
        },
      ],
    );

    answers.push(row.answer);

    const refused = ctx.client.imps.start({ name: 'dev' });

    await expect(refused).rejects.toMatchObject({ code: row.code });

    const stopped = await readImpByName(ctx.db, 'dev');
    const usage = await ctx.governor.readUsage();

    const vms = ctx.fake.alive.size;
    const trace = buildOperationTrace(ctx.db);

    await ctx.client.imps.start({ name: 'dev' });

    const started = await readImpByName(ctx.db, 'dev');

    const completed = trace.read();

    expect({
      stopped: stopped?.state,
      error: stopped?.error,
      reservedMib: usage.reservedMib,
      vms,
      writes: completed.writes.length,
      rolledBack: completed.rolledBack,
      started: started?.state,
      broken: await readBrokenInvariants(ctx, true),
    }).toStrictEqual({
      stopped: 'stopped',
      error: null,
      reservedMib: 0,
      vms: 0,
      writes: 8,
      rolledBack: [],
      started: 'running',
      broken: [],
    });
  },
);

// The release of the old lease writes outside a transaction, which no killer cuts, so this test
// stores what a death between its two writes leaves.
test('it boots a stopped imp once on a new subnet when impd died while its start gave up the old lease', async () => {
  const ctx = await setupTest((db) => db);
  const stopped = await readImpByName(ctx.db, 'dev');
  const lease = await readSlotLease(ctx.db, { impId: stopped?.id ?? '' });
  const wasHeld = await writeLeaseState(ctx.db, lease?.leaseId ?? '', 'retiring');

  await ctx.restartImpd(undefined, { env: { IMP_SUBNET: '10.70.0.0/16' } });
  await ctx.imps.waitForLifecycle();

  const vmsBeforeStart = ctx.fake.alive.size;
  const bootsBeforeStart = ctx.fake.boots.length;

  await ctx.client.imps.start({ name: 'dev' });

  const started = await readImpByName(ctx.db, 'dev');

  expect({
    wasHeld,
    vmsBeforeStart,
    state: started?.state,
    ip: started?.ip,
    boots: ctx.fake.boots.length - bootsBeforeStart,
    vms: ctx.fake.alive.size,
    broken: await readBrokenInvariants(ctx, true),
  }).toStrictEqual({
    wasHeld: true,
    vmsBeforeStart: 0,
    state: 'running',
    ip: '10.70.0.2',
    boots: 1,
    vms: 1,
    broken: [],
  });
});
