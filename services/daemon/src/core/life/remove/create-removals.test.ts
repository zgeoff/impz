import { expect, mock, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { withNamedImp } from '../../../test-utils/core/with-named-imp';
import { buildStubMounts } from '../../../test-utils/vm/build-stub-mounts';
import { buildStubUidProcesses } from '../../../test-utils/vm/build-stub-uid-processes';
import { createJails } from '../../../vm/backends/firecracker/create-jails';
import { readImpByName } from '../../rows/list-imps';
import { buildRefused, isRefused } from '../../tables/refused';
import { listSlotLeases } from '../leases/list-slot-leases';

async function setupTest(boundaries: TestImpdOptions['boundaries'] = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const chrootBase = mkdtempSync(join(tmpdir(), 'imp-removals-jail-'));

  stack.defer(() => {
    rmSync(chrootBase, { recursive: true, force: true });
  });

  const processes = buildStubUidProcesses();
  const mounts = buildStubMounts();

  const jails = createJails({
    jailerBin: 'jailer',
    firecrackerBin: '/usr/local/bin/firecracker',
    chrootBase,
    run: mounts.run,
    readMounts: mounts.readMounts,
    ...processes.deps,
  });

  const harness = await startTestImpd(stack, { boundaries, jails });

  return Object.assign(harness, { chrootBase, processes });
}

test('it removes the tap an imp booted with when it destroys the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  const [booted] = ctx.taps;

  invariant(booted !== undefined);

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  expect(ctx.removedTaps).toStrictEqual([booted]);
});

test('it removes the jail of a stopped imp that holds no VM when it destroys the imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await ctx.imps.createImp({ name: 'dev' });

  await withNamedImp(ctx.db, 'dev', ctx.imps.stopImp);

  const jail = join(ctx.chrootBase, 'firecracker', created.id);

  mkdirSync(join(jail, 'root'), { recursive: true });

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  expect(existsSync(jail)).toBeFalse();
});

test('it destroys an imp without waiting for a part that is slow to let its slot go, and frees the slot when the part has', async () => {
  const slow = Promise.withResolvers<void>();
  const freeSlot = mock(() => slow.promise);

  const ctx = await setupTest({
    startParts: [{ name: 'traffic', hooks: { afterSlotFreed: freeSlot } }],
  });

  await ctx.createTestImage('ubuntu');
  await ctx.imps.createImp({ name: 'dev' });

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  const held = await listSlotLeases(ctx.db);

  slow.resolve();

  await waitFor(async () => {
    const leases = await listSlotLeases(ctx.db);

    expect(leases).toStrictEqual([]);
  });

  expect([held.map((lease) => lease.state), freeSlot.mock.calls.length]).toStrictEqual([
    ['retiring'],
    1,
  ]);
});

test('it lets only the removal claim owner remove its stopped imp', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await createReadyImp(ctx.client, { name: 'reed' });

  await ctx.client.imps.stop({ name: 'reed' });

  const core = ctx.impd.tableCore;
  const owner = core.openClaims({ feature: 'fixture', recover: () => Promise.resolve() });
  const token = owner.buildToken('handed-over');

  await ctx.imps.withImpId(imp.id, async (held) => {
    invariant(held);

    const result = await core.transact((trx) =>
      core.imps.claimImp(trx, held, 'impd', {
        token,
        ownerMay: 'remove',
        isHidden: true,
        refusal: buildRefused('MOVED', 'Another host owns this imp.'),
      }),
    );

    invariant(!isRefused(result));
  });

  await expect(ctx.imps.destroyImpId(imp.id)).resolves.toMatchObject({ code: 'MOVED' });

  await ctx.imps.destroyImpId(imp.id, token);

  const left = await core.imps.listImps('all');

  expect(left).toStrictEqual([]);
});

test('it removes the imp once a create under way when its destroy was issued has booted', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const gate = ctx.fake.hold('boot');
  const creating = ctx.imps.createImp({ name: 'dev' });

  await gate.reached;

  const found = await readImpByName(ctx.db, 'dev');

  invariant(found);

  const destroying = withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  await waitFor(() => {
    expect(ctx.imps.countTurnQueue(found.id)).toBe(2);
  });

  gate.release();

  const created = await creating;

  await destroying;

  const left = await readImpByName(ctx.db, 'dev');

  expect(created.state).toBe('running');
  expect(left).toBeUndefined();
  expect(ctx.fake.alive.size).toBe(0);
});

test('it removes a running imp whose VM takes long to exit on the first call', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  ctx.processes.ownRoot(join(ctx.chrootBase, 'firecracker', imp.id, 'root'), 900_001);
  ctx.processes.start(900_001, 4242);

  // Firecracker takes this long to free many GiB of guest memory, past the
  // scans in which a process that still runs counts as surviving its kills.
  ctx.processes.exitSlowly(4242, 200);

  await withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  const left = await readImpByName(ctx.db, 'dev');

  expect(left).toBeUndefined();
});

test('it lists the imps while a removal waits for its VM to exit', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const imp = await ctx.imps.createImp({ name: 'dev' });

  ctx.processes.ownRoot(join(ctx.chrootBase, 'firecracker', imp.id, 'root'), 900_001);
  ctx.processes.start(900_001, 4242);
  ctx.processes.exitSlowly(4242, 200);

  const pause = ctx.processes.holdPause(100);
  const removing = withNamedImp(ctx.db, 'dev', ctx.imps.destroyImp);

  const first = await Promise.race([
    pause.reached.then(() => 'waiting'),
    removing.then(() => 'removed'),
  ]);

  const listed = await ctx.imps.listImps();

  pause.release();

  await removing;

  expect({ first, listed }).toStrictEqual({
    first: 'waiting',
    listed: [expect.objectContaining({ name: 'dev', state: 'running' })],
  });
});
