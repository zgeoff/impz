import { expect, onTestFinished, test } from 'bun:test';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { listSlotLeases } from '../../../platform/db/list-slot-leases';
import { removeSlotLease } from '../../../platform/db/remove-slot-lease';
import { writeLeaseAttachment } from '../../../platform/db/write-lease-attachment';
import { writeLeaseState } from '../../../platform/db/write-lease-state';
import { runSql } from '../../../test-utils/platform/run-sql';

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

test('it gives an imp from before slot leases its lease and link at start', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'dev' });
  const [lease] = await listSlotLeases(ctx.db);

  await removeSlotLease(ctx.db, lease?.leaseId ?? '');
  await runSql(ctx.db, "UPDATE imps SET guest_link = NULL WHERE name = 'dev'");

  await ctx.restartImpd();

  const leases = await listSlotLeases(ctx.db);

  const row = await ctx.db
    .selectFrom('imps')
    .select('guest_link')
    .where('id', '=', created.id)
    .executeTakeFirstOrThrow();

  expect([
    leases.map((held) => [held.impId, held.state]),
    JSON.parse(row.guest_link ?? 'null'),
  ]).toStrictEqual([[[created.id, 'open']], lease?.link]);
});

test('it refuses to start with namespaces off while a lease holds a namespace', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  const [lease] = await listSlotLeases(ctx.db);

  await writeLeaseAttachment(ctx.db, lease?.leaseId ?? '', {
    kind: 'netns',
    netns: 'imp-dev-0',
    tap: 'tap0',
    hostIf: 'imp0',
  });

  await expect(ctx.restartImpd()).rejects.toThrow(/IMP_GUEST_NETNS/v);
});

test('it starts with namespaces off when a running imp lost its VM and its tap cannot be recreated', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  ctx.fake.alive.clear();

  ctx.tapFailure.on = true;

  const restarted = await ctx.restartImpd();
  const imp = await restarted.imps.readImp({ kind: 'name', name: 'dev' });

  expect(imp.state).toBe('stopped');
});
