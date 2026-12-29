import { expect, onTestFinished, test } from 'bun:test';
import { copyFile, stat, writeFile } from 'node:fs/promises';
import { OperationError, waitForOperation } from '@impz/client';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { listImps, readImpByName } from '../../platform/db/list-imps';
import { listSlotLeases } from '../../platform/db/list-slot-leases';
import { readBrokenInvariants } from '../../test-utils/imps/read-broken-invariants';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { readGroupRecord } from '../../vm/backends/firecracker/group-record';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';

async function setupTest(options: TestImpdOptions = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, options);

  await ctx.createTestImage('ubuntu');

  return {
    ...ctx,
    restartImpd: ctx.restartImpd,
    readEnded: async (id: string) => {
      const [ended] = await Promise.allSettled([waitForOperation(ctx.client, id)]);
      const operation = await ctx.client.operations.get({ id });

      return { ended, operation };
    },
    listStates: async () => {
      const imps = await listImps(ctx.db);

      return imps.map((imp) => [imp.name, imp.state]);
    },
  };
}

test('it returns the operation of a create while the disk is still being copied', async () => {
  const gate = Promise.withResolvers<undefined>();
  const startedAtMs = Date.UTC(2026, 5, 2);

  const ctx = await setupTest({
    frozenClockMs: startedAtMs,
    cloneDisk: async (source, target) => {
      await gate.promise;
      await copyFile(source, target);
    },
  });

  const boot = ctx.fake.hold('boot');

  const operation = await ctx.client.imps.create({ name: 'dev' });
  const copying = await readImpByName(ctx.db, 'dev');

  ctx.advance(100);
  gate.resolve(undefined);

  try {
    await boot.reached;

    await waitFor(async () => {
      const copied = await readImpByName(ctx.db, 'dev');

      expect([copied?.state, copied?.diskBytes, copied?.diskChangedAtMs]).toStrictEqual([
        'creating',
        copying?.diskBytes,
        startedAtMs + 100,
      ]);
    });
  } finally {
    boot.release();
  }

  const ended = await waitForOperation(ctx.client, operation.id);
  const after = await ctx.listStates();

  expect(operation).toMatchObject({
    kind: 'imp.create',
    state: expect.toBeOneOf(['queued', 'running']),
  });

  expect([copying?.state, copying?.diskChangedAtMs]).toStrictEqual(['creating', startedAtMs]);
  expect(ended).toMatchObject({ impId: operation.impId, state: 'succeeded', error: null });
  expect(after).toStrictEqual([['dev', 'running']]);
});

test('it makes one imp for creates that share a retry key at once, and for one that comes later', async () => {
  const ctx = await setupTest();

  const input = { image: 'ubuntu', retryKey: 'orchard-1' };

  const [first, second] = await Promise.all([
    ctx.client.imps.create(input),
    ctx.client.imps.create(input),
  ]);

  await waitForOperation(ctx.client, first.id);

  const later = await ctx.client.imps.create(input);
  const imps = await listImps(ctx.db);

  expect([second.id, later.id, later.state]).toStrictEqual([first.id, first.id, 'succeeded']);
  expect(imps.map((imp) => imp.id)).toStrictEqual([first.impId ?? '']);
});

test('it answers a retry with the first operation after impd restarts', async () => {
  const ctx = await setupTest();

  const input = { name: 'dev', retryKey: 'orchard-1' };

  const first = await ctx.client.imps.create(input);

  await waitForOperation(ctx.client, first.id);

  await ctx.restartImpd();

  const retried = await ctx.client.imps.create(input);

  expect(retried).toMatchObject({ id: first.id, impId: first.impId, retryKey: 'orchard-1' });
});

test('it refuses a retry key with other input and makes no second imp', async () => {
  const ctx = await setupTest();
  const first = await ctx.client.imps.create({ name: 'dev', retryKey: 'orchard-1' });

  const conflicting = ctx.client.imps.create({ name: 'other', retryKey: 'orchard-1' });

  await expect(conflicting).rejects.toMatchObject({
    code: 'CONFLICT',
    data: { kind: 'operation', name: 'orchard-1' },
  });

  await waitForOperation(ctx.client, first.id);

  const states = await ctx.listStates();

  expect(states).toStrictEqual([['dev', 'running']]);
});

test('it keeps the retry keys of two callers apart', async () => {
  const ctx = await setupTest();
  const made = await ctx.client.tokens.create({ name: 'ci', scope: 'manage' });

  const input = { image: 'ubuntu', retryKey: 'orchard-1' };

  const mine = await ctx.client.imps.create(input);
  const theirs = await ctx.buildClient(made.secret).imps.create(input);

  await Promise.all([
    waitForOperation(ctx.client, mine.id),
    waitForOperation(ctx.client, theirs.id),
  ]);

  expect(theirs.impId).not.toBe(mine.impId);
});

test('it removes the imp and all it claimed when the disk copy fails, and keeps the reason', async () => {
  const ctx = await setupTest({
    cloneDisk: async (_source, target) => {
      await writeFile(target, 'half a disk');

      throw new Error('the copy stopped\nwith a log');
    },
  });

  const created = await ctx.client.imps.create({ name: 'dev' });
  const result = await ctx.readEnded(created.id);
  const leases = await listSlotLeases(ctx.db);

  expect(result.operation).toMatchObject({
    state: 'failed',
    error: { code: 'CREATE_FAILED', message: 'the copy stopped' },
  });

  expect(result.ended).toMatchObject({ reason: expect.any(OperationError) });

  const states = await ctx.listStates();

  expect([states, leases]).toStrictEqual([[], []]);

  const broken = await readBrokenInvariants(ctx, true);

  expect(broken).toBeEmpty();
});

test('it keeps the imp in error when its boot fails, and gives the same reason', async () => {
  const ctx = await setupTest();

  ctx.fake.queue('boot', 'fail');

  const created = await ctx.client.imps.create({ name: 'dev' });
  const result = await ctx.readEnded(created.id);
  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect([result.operation.state, imp.state]).toStrictEqual(['failed', 'error']);
  expect(imp.error).toBeString();
  expect(result.operation.error?.message).toBe(imp.error ?? '');
});

test('it stamps a same-size disk when sizing finishes after a boot setup failure', async () => {
  const grow = Promise.withResolvers<boolean>();
  const startedAtMs = Date.UTC(2026, 5, 2);

  const ctx = await setupTest({
    frozenClockMs: startedAtMs,
    growFilesystem: () => grow.promise,
    boundaries: {
      host: {
        memoryLimit: {
          setGuestMib: () => {
            throw new Error('the memory limit could not be set');
          },
        },
      },
    },
  });

  const created = await ctx.client.imps.create({ name: 'dev', diskMib: 1024 });

  try {
    await waitFor(async () => {
      const sizing = await readImpByName(ctx.db, 'dev');

      expect([sizing?.state, sizing?.diskChangedAtMs]).toStrictEqual(['error', startedAtMs]);
    });

    ctx.advance(100);
  } finally {
    grow.resolve(true);
  }

  const result = await ctx.readEnded(created.id);
  const saved = await readImpByName(ctx.db, 'dev');

  expect(result.operation.error?.message).toBe('the memory limit could not be set');

  expect([
    saved?.state,
    saved?.diskBytes,
    saved?.isDiskGrowPending,
    saved?.diskChangedAtMs,
  ]).toStrictEqual(['error', 1024 ** 3, false, startedAtMs + 100]);
});

test('it keeps the sized disk and boot error when the failed boot leaves a VM alive', async () => {
  const grow = Promise.withResolvers<boolean>();

  const ctx = await setupTest({ growFilesystem: () => grow.promise });

  ctx.fake.hooks.onUp = (vm) => {
    const group = readGroupRecord(buildTestVmPaths(ctx.dataDir, vm.impId));

    invariant(group?.vmm);

    ctx.fake.setOwner(group.vmm.pid, { uid: null, cgroup: null });

    return Promise.reject(new Error('the guest could not start'));
  };

  const created = await ctx.client.imps.create({ name: 'dev', diskMib: 1024 });

  const before = await waitFor(
    async () => {
      const failed = await readImpByName(ctx.db, 'dev');

      expect(failed).toMatchObject({ state: 'error', vmId: expect.any(String) });

      invariant(typeof failed?.vmId === 'string' && failed.vmId.length > 0);

      const pid = ctx.fake.findPid(failed.vmId);

      invariant(pid !== null);

      // A second stop could clean up the survivor now that its ownership is visible again.
      ctx.fake.setOwner(pid, { uid: process.getuid?.() ?? 0, cgroup: null });

      return { id: failed.id, vmId: failed.vmId, error: failed.error, pid };
    },
    { timeoutMs: 2000, label: 'the failed boot with its surviving VM' },
  ).finally(() => {
    grow.resolve(true);
  });

  const result = await ctx.readEnded(created.id);
  const saved = await readImpByName(ctx.db, 'dev');

  expect([before.error, result.operation.error?.message]).toStrictEqual([
    'cannot verify VM ownership',
    'cannot verify VM ownership',
  ]);

  expect([saved?.state, saved?.vmId, saved?.error]).toStrictEqual([
    'error',
    before.vmId,
    before.error,
  ]);

  const disk = await stat(buildImpPaths(ctx.dataDir, before.id).disk);

  expect([
    disk.size,
    saved?.diskBytes,
    saved?.diskChangedAtMs,
    ctx.fake.findPid(before.vmId),
  ]).toStrictEqual([1024 ** 3, 1024 ** 3, null, before.pid]);
});

test('it removes the imp of a create that the RAM budget refuses', async () => {
  const ctx = await setupTest({ env: { IMP_RAM_BUDGET_MIB: '256' } });
  const created = await ctx.client.imps.create({ name: 'dev', memoryMib: 512 });
  const result = await ctx.readEnded(created.id);

  expect(result.operation).toMatchObject({
    state: 'failed',
    error: { code: 'RAM_BUDGET_EXCEEDED' },
  });

  const states = await ctx.listStates();

  expect(states).toBeEmpty();
});

test('it removes the imp of a cancelled create once its running step ends', async () => {
  const gate = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      await gate.promise;
      await copyFile(source, target);
    },
  });

  const created = await ctx.client.imps.create({ name: 'dev' });
  const cancelled = await ctx.client.operations.cancel({ id: created.id });

  gate.resolve(undefined);

  const result = await ctx.readEnded(created.id);

  expect(cancelled.cancelRequested).toBeTrue();
  expect(result.operation).toMatchObject({ state: 'cancelled', error: { code: 'cancelled' } });

  const states = await ctx.listStates();

  expect(states).toBeEmpty();
});

test('it copies the disk again after a restart cut the first copy', async () => {
  const copies: string[] = [];
  const cut = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      copies.push(target);

      if (copies.length === 1) {
        await writeFile(target, 'half a disk');

        cut.resolve(undefined);

        await new Promise<never>(() => {});
      }

      await copyFile(source, target);
    },
  });

  const created = await ctx.client.imps.create({ name: 'dev' });

  await cut.promise;

  await ctx.restartImpd();

  const ended = await waitForOperation(ctx.client, created.id);

  expect(ended.state).toBe('succeeded');

  invariant(created.impId !== null);

  const disk = await Bun.file(ctx.storage.resolveImpPaths(created.impId).disk).text();

  expect(copies).toHaveLength(2);

  const leftovers = await Promise.all(copies.map((staged) => Bun.file(staged).exists()));

  expect(leftovers).toStrictEqual([false, false]);
  expect(disk).toBe('rootfs');

  const states = await ctx.listStates();

  expect(states).toStrictEqual([['dev', 'running']]);
});

test('it removes the imp of a create that reaches its boot while impd stops', async () => {
  const gate = Promise.withResolvers<undefined>();

  const ctx = await setupTest({
    cloneDisk: async (source, target) => {
      await gate.promise;
      await copyFile(source, target);
    },
  });

  const created = await ctx.client.imps.create({ name: 'dev' });

  const sleeping = ctx.imps.sleepAllImps();

  gate.resolve(undefined);

  await sleeping;

  const result = await ctx.readEnded(created.id);

  expect(result.operation).toMatchObject({
    state: 'failed',
    error: { code: 'SERVICE_UNAVAILABLE' },
  });

  const states = await ctx.listStates();

  expect(states).toBeEmpty();
});
