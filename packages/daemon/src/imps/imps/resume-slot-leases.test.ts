import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { listSlotLeases } from '../../platform/db/list-slot-leases';
import { writeLeaseState } from '../../platform/db/write-lease-state';

function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  return startTestImpd(stack);
}

test('it finishes the release of a retiring lease at start, before it accepts work', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  const [lease] = await listSlotLeases(ctx.db);

  await writeLeaseState(ctx.db, lease?.leaseId ?? '', 'retiring');

  await ctx.restartImpd();

  const leases = await listSlotLeases(ctx.db);

  expect(leases).toStrictEqual([]);
});

test('it recreates the tap of a running imp at start, as a container restart took it', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'dev' });

  ctx.taps.length = 0;

  await ctx.restartImpd();

  expect(ctx.taps).toStrictEqual([`imp${String(created.slot)}`]);
});
