import { expect, onTestFinished, test } from 'bun:test';
import { buildSeedClaim } from '@impz/testing/stand-in/build-seed-claim';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import { createImpdTables } from '../../impd/create-impd-tables';
import { writeUnknownBoot } from '../../platform/db/list-cold-boots';
import {
  removeIdentityReset,
  removeImpRow,
  updateImpActivity,
  updateImpRequest,
} from '../../platform/db/list-imps';
import { commitImpWrites } from '../../platform/db/observe-imp-writes';
import { withImpTransaction } from '../../platform/db/with-imp-transaction';
import { buildSeeder } from '../../test-utils/build-seeder';
import { commitTestReceive } from '../../test-utils/imp-ops/commit-test-receive';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { createTestDatabase } from '../../test-utils/platform/create-test-database';
import { seedImpFact } from '../../test-utils/platform/seed-imp-fact';
import { seedMoveClaim, updateImpMove } from '../../test-utils/platform/seed-move-claim';
import { buildMockWakeParams } from '../../test-utils/vm/build-mock-wake-params';
import { writeClaimedGuest } from '../../vm/runtime/write-claimed-guest';
import { checkReboot } from '../life/boot/check-reboot';
import { buildRefused } from '../tables/refused';
import type { ImpID } from '../tables/types';
import { createTurns } from '../turns/create-turns';
import { isHeldRecord } from '../turns/is-held-record';
import { writeImpFact } from './write-imp-fact';

async function setupTest() {
  const deps = await createTestDatabase(() => 100);

  const activity = { count: 0 };

  const assembly = await createImpdTables(
    deps.db,
    {
      withImp: () => {
        throw new Error('Unexpected turn.');
      },
      requireRunningImp: () => {
        throw new Error('Unexpected start.');
      },
      countTurnQueue: () => activity.count,
      tracker: { count: () => activity.count },
    },
    null,
  );

  const core = assembly.tableCore;
  const warnings: string[] = [];

  const turns = createTurns((held, requested) => {
    warnings.push(held, requested);
  });

  const shown: unknown[] = [];
  const all: unknown[] = [];
  const gate = Promise.withResolvers<void>();

  onTestFinished(() => {
    gate.resolve();
  });

  const read = async (id: string) => {
    const rows = await core.readViewImps([id]);

    return rows[0] ?? null;
  };

  return {
    ...deps,
    activity,
    warnings,
    core,
    turns,
    shown,
    all,
    gate,
    read,
    seed: buildSeeder(deps),
    recordAll: (news: unknown) => {
      all.push(news);
    },
    recordShown: (news: unknown) => {
      shown.push(news);
    },
  };
}

test('it shows an arriving imp as new and a handed-over imp as removed', async () => {
  const ctx = await setupTest();

  ctx.core.imps.followImps('shown', ctx.recordShown);
  ctx.core.imps.followImps('all', ctx.recordAll);

  const staged = await ctx.seed.imp({ moveState: 'receiving' });
  const hidden = await ctx.read(staged.id);

  await commitTestReceive(ctx.db, staged.id, 200);

  const arrived = await ctx.read(staged.id);

  await updateImpMove(ctx.db, staged.id, 'sending');

  const sending = await ctx.read(staged.id);

  await updateImpMove(ctx.db, staged.id, 'moved');

  const moved = await ctx.read(staged.id);

  await withImpTransaction(ctx.db, (trx, at) => removeImpRow(trx, staged.id, at));

  expect(ctx.all).toHaveLength(5);

  expect(ctx.all).toStrictEqual([
    { before: null, after: hidden },
    { before: hidden, after: arrived },
    { before: arrived, after: sending },
    { before: sending, after: moved },
    { before: moved, after: null },
  ]);

  expect(ctx.shown).toStrictEqual([
    { before: null, after: arrived },
    { before: arrived, after: sending },
    { before: sending, after: null },
  ]);
});

test('it publishes only the first and final snapshots of a commit', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();
  const before = await ctx.read(imp.id);

  ctx.core.imps.followImps('all', ctx.recordAll);

  await withImpTransaction(ctx.db, async (trx, at) => {
    await seedMoveClaim(trx, at, imp.id, 'sending');
    await seedMoveClaim(trx, at, imp.id, 'moved');
  });

  const after = await ctx.read(imp.id);

  expect(ctx.all).toStrictEqual([{ before, after }]);
});

test('it skips a refused core transaction and a rolled back durable step before the next commit', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();
  const before = await ctx.read(imp.id);

  const id = toTagged<ImpID>(imp.id);

  ctx.core.imps.followImps('all', ctx.recordAll);

  await ctx.core.transact(async (trx) => {
    await ctx.core.imps.writeImp(trx, { id, by: 'impd' }, { name: 'cedar' });

    return buildRefused('CANCELLED', 'Cancelled.');
  });

  const failed = commitImpWrites(ctx.db, async (trx) => {
    await seedMoveClaim(trx, 100, id, 'sending');

    throw new Error('failed step');
  });

  await expect(failed).rejects.toThrow('failed step');

  await ctx.core.transact((trx) =>
    ctx.core.imps.writeImp(trx, { id, by: 'impd' }, { name: 'cherry' }),
  );

  const after = await ctx.read(id);

  expect(ctx.all).toStrictEqual([{ before, after }]);
});

test('it closes the old VM before a same-turn restart and queues a fresh listener turn', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.runningImp();

  const calls: string[] = [];
  const visits: Promise<void>[] = [];
  const authority: boolean[] = [];

  await ctx.turns.withImp(imp.id, () =>
    ctx.turns.withRecord(imp, async (held) => {
      ctx.core.imps.followImps('all', (news) => {
        authority.push(isHeldRecord(held));
        calls.push(String(news.after?.state));

        const visit = ctx.turns.withImp(imp.id, () => {
          calls.push('listener turn');

          return Promise.resolve();
        });

        visits.push(visit);
      });

      await seedImpFact(ctx.db, imp.id, { kind: 'stopped' });

      calls.push('restart');

      await seedImpFact(ctx.db, imp.id, {
        kind: 'booted',
        vmID: 'v_new',
        bootID: null,
        cause: 'start',
        firecrackerVersion: 'v1.17.0',
        identityReset: false,
        detail: {},
      });

      calls.push('leave');
    }),
  );

  await Promise.all(visits);

  expect(authority).toStrictEqual([false, false]);
  expect(ctx.warnings).toBeEmpty();

  expect(calls).toStrictEqual([
    'stopped',
    'restart',
    'running',
    'leave',
    'listener turn',
    'listener turn',
  ]);
});

test('it leaves both nested fork turns and the inner try turn outside the listener', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  const visits: Promise<string>[] = [];

  ctx.core.imps.followImps('all', () => {
    const visit = ctx.turns.withImp('copy', () => Promise.resolve('free'));

    visits.push(visit);
  });

  await ctx.turns.withImp(
    'copy',
    () =>
      ctx.turns.withImp(
        imp.id,
        () => ctx.turns.tryWithImp('other', () => updateImpMove(ctx.db, imp.id, 'sending')),
        {
          fork: { kind: 'memory', sourceID: imp.id, destinationID: 'copy' },
        },
      ),
    { creating: true },
  );

  const entered = await Promise.all(visits);

  expect(ctx.warnings).toBeEmpty();
  expect(entered).toStrictEqual(['free']);
});

test('it ignores a stale sleep and still delivers a committed one if a listener throws', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.runningImp();
  const before = await ctx.read(imp.id);

  ctx.core.imps.followImps('all', () => {
    throw new Error('listener failed');
  });

  ctx.core.imps.followImps('all', ctx.recordAll);

  await commitImpWrites(ctx.db, (trx) =>
    writeImpFact(trx, {
      id: imp.id,
      at: 200,
      fact: { kind: 'sleeping', vmID: 'v_old', sleptAt: new Date(200), detail: {} },
    }),
  );

  await commitImpWrites(ctx.db, (trx) =>
    writeImpFact(trx, {
      id: imp.id,
      at: 300,
      fact: { kind: 'sleeping', vmID: imp.vmId, sleptAt: new Date(300), detail: {} },
    }),
  );

  const after = await ctx.read(imp.id);

  expect(ctx.all).toStrictEqual([{ before, after }]);
});

test('it follows the subscribers at commit even when the transaction started without one', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();
  const before = await ctx.read(imp.id);

  const started = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();

  onTestFinished(() => {
    commit.resolve();
  });

  const changing = withImpTransaction(ctx.db, async (trx, at) => {
    started.resolve();

    await ctx.gate.promise;
    await seedMoveClaim(trx, at, imp.id, 'sending');

    written.resolve();

    await commit.promise;
  });

  await started.promise;

  const stop = ctx.core.imps.followImps('all', ctx.recordAll);

  ctx.gate.resolve();

  await written.promise;

  stop();

  ctx.core.imps.followImps('shown', ctx.recordShown);

  expect(ctx.shown).toBeEmpty();

  commit.resolve();

  await changing;

  const after = await ctx.read(imp.id);

  expect(ctx.all).toBeEmpty();
  expect(ctx.shown).toStrictEqual([{ before, after }]);
});

test('it does not replay a commit when its listener subscribes another listener', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();
  const second = await ctx.seed.imp({ slot: 1, ip: '10.66.0.6' });

  const stop = ctx.core.imps.followImps('all', () => {
    stop();

    ctx.core.imps.followImps('shown', ctx.recordShown);
  });

  await withImpTransaction(ctx.db, async (trx, at) => {
    await seedMoveClaim(trx, at, imp.id, 'sending');
    await seedMoveClaim(trx, at, second.id, 'sending');
  });

  const sending = await ctx.read(imp.id);

  await withImpTransaction(ctx.db, (trx, at) => removeImpRow(trx, imp.id, at));

  expect(ctx.shown).toStrictEqual([{ before: sending, after: null }]);
});

test('it hides an image builder from shown followers and keeps it visible to all', async () => {
  const ctx = await setupTest();

  ctx.core.imps.followImps('shown', ctx.recordShown);
  ctx.core.imps.followImps('all', ctx.recordAll);

  const helper = await ctx.seed.imp({ kind: 'builder' });
  const after = await ctx.read(helper.id);

  expect(ctx.all).toStrictEqual([{ before: null, after }]);
  expect(ctx.shown).toBeEmpty();
});

test('it includes the new boot and cleared identity in a single claimed wake', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.sleepingImp({ isIdentityResetPending: true });
  const before = await ctx.read(imp.id);

  ctx.core.imps.followImps('all', ctx.recordAll);

  await commitImpWrites(ctx.db, (trx) =>
    writeClaimedGuest(trx, {
      params: buildMockWakeParams({ impId: imp.id }),
      bootId: 'boot-1',
      at: 200,
      firecrackerVersion: '1.11.0',
      marks: {},
    }),
  );

  const after = await ctx.read(imp.id);

  expect(after).toMatchObject({
    state: 'running',
    needsNewIdentity: false,
    coldBoots: [{ bootID: 'boot-1', cause: 'unknown', atMs: 200 }],
  });

  expect(ctx.all).toStrictEqual([{ before, after }]);
});

test('it reports a standalone identity reset with the last boot and no event', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.runningImp({ isIdentityResetPending: true });
  const before = await ctx.read(imp.id);
  const head = await ctx.db.log.readHead();

  ctx.core.imps.followImps('all', ctx.recordAll);

  await removeIdentityReset(ctx.db, imp.id);

  const after = await ctx.read(imp.id);
  const end = await ctx.db.log.readHead();

  expect(ctx.all).toStrictEqual([{ before, after }]);
  expect(after?.needsNewIdentity).toBeFalse();
  expect(end).toBe(head);
});

test('it publishes newer activity and requests without logging events or reporting stale times', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();
  const before = await ctx.read(imp.id);
  const head = await ctx.db.log.readHead();

  ctx.core.imps.followImps('all', ctx.recordAll);

  await updateImpActivity(ctx.db, imp.id, new Date(200));

  const active = await ctx.read(imp.id);

  await updateImpRequest(ctx.db, imp.id, new Date(300));

  const requested = await ctx.read(imp.id);

  await updateImpActivity(ctx.db, imp.id, new Date(150));
  await updateImpRequest(ctx.db, imp.id, new Date(100));

  const end = await ctx.db.log.readHead();

  expect(ctx.all).toStrictEqual([
    { before, after: active },
    { before: active, after: requested },
  ]);

  expect(requested).toMatchObject({ lastActiveAtMs: 300, lastRequestAtMs: 300 });
  expect(end).toBe(head);
});

test('it skips duplicate boots and net-zero writes even when activity changes', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp();

  await writeUnknownBoot(ctx.db, imp.id, 'boot', new Date(200));

  ctx.core.imps.followImps('all', ctx.recordAll);

  await writeUnknownBoot(ctx.db, imp.id, 'boot', new Date(300));

  await withImpTransaction(ctx.db, async (trx, at) => {
    await seedMoveClaim(trx, at, imp.id, 'sending');

    ctx.activity.count = 1;

    await seedMoveClaim(trx, at, imp.id, null);
  });

  expect(ctx.all).toBeEmpty();
});

test('it reveals a receiving imp to shown followers on authorized claim release', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp({ moveState: 'receiving', moveTicketId: 'delivery' });

  const id = toTagged<ImpID>(imp.id);

  ctx.core.imps.followImps('shown', ctx.recordShown);

  await ctx.core.transact((trx) =>
    ctx.core.imps.writeImp(
      trx,
      { id, by: 'impd', token: buildSeedClaim(id, 'dev', 'receiving', 'delivery').token },
      { claim: null },
    ),
  );

  const after = await ctx.read(id);

  expect(after?.claim).toBeNull();
  expect(ctx.shown).toStrictEqual([{ before: null, after }]);
});

test('it reads no move ticket for a public snapshot of a sending imp', async () => {
  const ctx = await setupTest();
  const imp = await ctx.seed.imp({ moveState: 'sending' });

  ctx.core.imps.followImps('all', ctx.recordAll);

  const log = buildStatementLog(ctx.db);

  await updateImpActivity(ctx.db, imp.id, new Date(200));

  expect(ctx.all).toHaveLength(1);
  expect(log.statements.join(' ')).not.toContain('move_send_tickets');
});

test('it distinguishes a held disk from a free disk when neither has a boot ID', async () => {
  const ctx = await setupTest();
  const running = await ctx.seed.runningImp();
  const free = await ctx.seed.imp({ slot: 1, ip: '10.66.0.3' });
  const before = await ctx.read(running.id);

  ctx.core.imps.followImps('all', ctx.recordAll);
  ctx.core.imps.followImps('shown', ctx.recordShown);

  const held = await seedImpFact(ctx.db, running.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(100),
    oom: false,
    fault: { owners: null, seenAt: 100, bootID: null },
  });

  const after = await ctx.read(held.id);
  const peer = await ctx.read(free.id);

  invariant(after);

  expect(before).toMatchObject({ diskChangedAtMs: null, hasHostFaultHold: false });

  expect(after).toMatchObject({
    diskChangedAtMs: 100,
    hostFaultBootID: null,
    hasHostFaultHold: true,
  });

  expect(peer).toMatchObject({
    diskChangedAtMs: 100,
    hostFaultBootID: null,
    hasHostFaultHold: false,
  });

  const head = await ctx.db.log.readHead();

  await ctx.turns.withImp(held.id, () =>
    ctx.turns.withRecord(held, (record) =>
      checkReboot(ctx.db, record, { readFlag: () => 'unknown', readCurrentBootId: () => 'boot-2' }),
    ),
  );

  const unchanged = await ctx.db.log.readHead();

  expect(unchanged).toBe(head);

  await ctx.turns.withImp(held.id, () =>
    ctx.turns.withRecord(held, (record) =>
      checkReboot(ctx.db, record, { readFlag: () => 'clear', readCurrentBootId: () => null }),
    ),
  );

  const cleared = await ctx.read(held.id);

  expect(cleared).toStrictEqual({ ...after, hasHostFaultHold: false, error: null });

  const repaired = await ctx.db.log.readHead();

  expect(repaired).toBe(head + 1);

  expect(ctx.all).toStrictEqual([
    { before, after },
    { before: after, after: cleared },
  ]);

  expect(ctx.shown).toStrictEqual(ctx.all);
});

test('it changes both fault columns together and checks the current hold inside the turn', async () => {
  const ctx = await setupTest();
  const running = await ctx.seed.runningImp();

  const read = () =>
    ctx.db
      .selectFrom('imps')
      .select(['oops_hold', 'oops_boot_id', 'host_fault_boot_id'])
      .where('id', '=', running.id)
      .executeTakeFirstOrThrow();

  const held = await seedImpFact(ctx.db, running.id, {
    kind: 'lost',
    sleptAt: null,
    awakeUntil: new Date(100),
    oom: false,
    fault: { owners: null, seenAt: 100, bootID: 'boot-1' },
  });

  const initial = await read();

  expect(initial).toStrictEqual({
    oops_hold: 1,
    oops_boot_id: 'boot-1',
    host_fault_boot_id: 'boot-1',
  });

  const head = await ctx.db.log.readHead();

  const watch = { readFlag: () => 'set' as const, readCurrentBootId: () => 'boot-2' };

  const stale = await ctx.turns.withImp(held.id, () =>
    ctx.turns.withRecord(held, async (record) => {
      await seedImpFact(ctx.db, record.id, {
        kind: 'failed',
        survivor: null,
        error: 'boot timed out',
        endedVM: 'v_retry',
        unexpected: true,
        fault: { owners: null, seenAt: 110, bootID: 'boot-2' },
      });

      await checkReboot(ctx.db, record, watch);

      return record;
    }),
  );

  const later = await read();
  const after = await ctx.db.log.readHead();

  expect(later).toStrictEqual({
    oops_hold: 1,
    oops_boot_id: 'boot-2',
    host_fault_boot_id: 'boot-2',
  });

  expect(after).toBe(head + 1);

  await expect(checkReboot(ctx.db, stale, { ...watch, readFlag: () => 'clear' })).rejects.toThrow(
    "a state write needs the imp's lock",
  );

  await ctx.turns.withImp(held.id, () =>
    ctx.turns.withRecord(held, (record) =>
      checkReboot(ctx.db, record, { ...watch, readCurrentBootId: () => 'boot-3' }),
    ),
  );

  const cleared = await read();

  expect(cleared).toStrictEqual({ oops_hold: 0, oops_boot_id: null, host_fault_boot_id: null });
});
