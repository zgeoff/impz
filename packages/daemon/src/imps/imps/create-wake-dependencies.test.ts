import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import invariant from 'tiny-invariant';
import { listSlotLeases } from '../../platform/db/list-slot-leases';
import { runSql } from '../../test-utils/platform/run-sql';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, { env: { IMP_GUEST_NETNS: 'true' } });

  await ctx.createTestImage('ubuntu');

  return ctx;
}

test('#prepareNetwork moves the host-tap lease of a sleeping imp to a namespace with its stored link', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await ctx.imps.sleepImp('dev');

  // an imp that last ran with namespaces off
  await runSql(
    ctx.db,
    `UPDATE slot_leases SET attachment = '{"kind":"host-tap","tap":"imp${String(imp.slot)}"}'`,
  );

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

test('#prepareNetwork builds the namespace once, and a second wake of the imp builds nothing', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await ctx.imps.sleepImp('dev');

  await runSql(
    ctx.db,
    `UPDATE slot_leases SET attachment = '{"kind":"host-tap","tap":"imp${String(imp.slot)}"}'`,
  );

  ctx.netnsBuilt.length = 0;

  await ctx.imps.wakeImp('dev');
  await ctx.imps.sleepImp('dev');
  await ctx.imps.wakeImp('dev');

  expect(ctx.netnsBuilt).toHaveLength(1);
});

test('#prepareNetwork keeps the egress chain of an imp with a non-default policy across the move', async () => {
  const ctx = await setupTest();
  const imp = await ctx.imps.createImp({ name: 'dev', policy: { mode: 'none', allow: [] } });

  await ctx.imps.sleepImp('dev');

  await runSql(
    ctx.db,
    `UPDATE slot_leases SET attachment = '{"kind":"host-tap","tap":"imp${String(imp.slot)}"}'`,
  );

  await ctx.imps.wakeImp('dev');

  const ruleset = ctx.nftScripts.at(-1) ?? '';

  expect(ruleset).toContain(`"imp${String(imp.slot)}" : jump slot${String(imp.slot)}`);
});
