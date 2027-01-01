import { expect, onTestFinished, test } from 'bun:test';
import { copyFile, stat, writeFile } from 'node:fs/promises';
import { OperationError, waitForOperation } from '@impz/client';
import { readOperation } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpdOptions } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { listImps, readImpByName } from '../../platform/db/list-imps';
import { readBrokenInvariants } from '../../test-utils/imps/read-broken-invariants';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { createCpuCgroups } from '../../vm/backends/firecracker/cpu-cgroups';
import { readGroupRecord } from '../../vm/backends/firecracker/group-record';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { listSlotLeases } from '../life/leases/list-slot-leases';

async function setupTest(options: TestImpdOptions = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, options);

  await ctx.createTestImage('ubuntu');

  // assigned, not spread: a spread keeps the impd that a restart replaces
  return Object.assign(ctx, {
    readEnded: async (id: string) => {
      const [ended] = await Promise.allSettled([waitForOperation(ctx.client, id)]);
      const operation = await ctx.client.operations.get({ id });

      return { ended, operation };
    },
    listStates: async () => {
      const imps = await listImps(ctx.db);

      return imps.map((imp) => [imp.name, imp.state]);
    },
  });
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

  const operation = await ctx.client.imps.startCreate({ name: 'dev' });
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
  expect(ended).toMatchObject({ impID: operation.impID, state: 'succeeded', error: null });
  expect(after).toStrictEqual([['dev', 'running']]);
});

test('it makes one imp for creates that share a retry key at once, and for one that comes later', async () => {
  const ctx = await setupTest();

  const input = { image: 'ubuntu', retryKey: 'orchard-1' };

  const [first, second] = await Promise.all([
    ctx.client.imps.startCreate(input),
    ctx.client.imps.startCreate(input),
  ]);

  await waitForOperation(ctx.client, first.id);

  const later = await ctx.client.imps.startCreate(input);
  const imps = await listImps(ctx.db);

  expect([second.id, later.id, later.state]).toStrictEqual([first.id, first.id, 'succeeded']);
  expect(imps.map((imp) => imp.id)).toStrictEqual([first.impID ?? '']);
});

test('it answers a retry with the first operation after impd restarts', async () => {
  const ctx = await setupTest();

  const input = { name: 'dev', retryKey: 'orchard-1' };

  const first = await ctx.client.imps.startCreate(input);

  await waitForOperation(ctx.client, first.id);

  await ctx.restartImpd();

  const retried = await ctx.client.imps.startCreate(input);

  expect(retried).toMatchObject({ id: first.id, impID: first.impID, retryKey: 'orchard-1' });
});

test('it answers a repeated create with the first imp after its image has gone', async () => {
  const ctx = await setupTest();

  await ctx.client.images.alias({ alias: 'tools', image: 'ubuntu' });

  const input = { name: 'dev', image: 'tools', retryKey: 'orchard-1' };

  const created = await ctx.client.imps.startCreate(input);

  await waitForOperation(ctx.client, created.id);

  await ctx.client.images.unalias({ alias: 'tools' });
  await ctx.restartImpd();

  const repeated = await ctx.buildRawClient(TEST_TOKEN).imps.create(input);

  expect(repeated).toStrictEqual({
    operationID: created.id,
    state: 'succeeded',
    result: expect.objectContaining({ id: created.impID, name: 'dev' }),
    error: null,
  });
});

test('it refuses a repeated create whose imp was removed, and makes no other imp', async () => {
  const ctx = await setupTest();

  const input = { name: 'dev', retryKey: 'orchard-1' };

  const created = await ctx.client.imps.startCreate(input);

  await waitForOperation(ctx.client, created.id);

  await ctx.client.imps.remove({ name: 'dev' });

  await expect(ctx.client.imps.startCreate(input)).rejects.toMatchObject({
    code: 'NOT_FOUND',
    data: { kind: 'imp', name: created.impID },
  });

  const states = await ctx.listStates();

  expect(states).toBeEmpty();
});

test('it refuses a retry key with other input and makes no second imp', async () => {
  const ctx = await setupTest();
  const first = await ctx.client.imps.startCreate({ name: 'dev', retryKey: 'orchard-1' });

  const conflicting = ctx.client.imps.startCreate({ name: 'other', retryKey: 'orchard-1' });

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

  const mine = await ctx.client.imps.startCreate(input);
  const theirs = await ctx.buildClient(made.secret).imps.startCreate(input);

  await Promise.all([
    waitForOperation(ctx.client, mine.id),
    waitForOperation(ctx.client, theirs.id),
  ]);

  expect(theirs.impID).not.toBe(mine.impID);
});

test('it removes the imp and all it claimed when the disk copy fails, and keeps the reason', async () => {
  const ctx = await setupTest({
    cloneDisk: async (_source, target) => {
      await writeFile(target, 'half a disk');

      throw new Error('the copy stopped\nwith a log');
    },
  });

  const created = await ctx.client.imps.startCreate({ name: 'dev' });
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

  const created = await ctx.client.imps.startCreate({ name: 'dev' });
  const result = await ctx.readEnded(created.id);
  const imp = await ctx.client.imps.get({ name: 'dev' });

  expect([result.operation.state, imp.state]).toStrictEqual(['failed', 'error']);
  expect(imp.error).toBeString();
  expect(result.operation.error?.message).toBe(imp.error ?? '');
});

test.each([
  {
    title: 'a failed disk copy',
    isCancelled: false,
    state: 'failed',
    error: { code: 'CREATE_FAILED', message: 'the copy stopped' },
  },
  {
    title: 'a cancel',
    isCancelled: true,
    state: 'cancelled',
    error: { code: 'cancelled', message: 'the copy stopped' },
  },
] as const)(
  'it keeps the end of a create after $title while its clean-up is stuck',
  async (row) => {
    const copying = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    const disk = { isBusy: true };

    const ctx = await setupTest({
      createStorage: (dataDir) => {
        const storage = createXfsBackend({
          dataDir,
          run: runCommand,
          now: Date.now,
          cloneFile: async () => {
            copying.resolve(undefined);

            await gate.promise;

            throw new Error('the copy stopped');
          },
        });

        return {
          ...storage,
          removeImpDisk: (id, kept) =>
            disk.isBusy
              ? Promise.reject(new Error('the disk is busy'))
              : storage.removeImpDisk(id, kept),
        };
      },
    });

    const created = await ctx.client.imps.startCreate({ name: 'dev' });

    await copying.promise;

    if (row.isCancelled) {
      await ctx.client.operations.cancel({ id: created.id });
    }

    gate.resolve(undefined);

    const first = await ctx.readEnded(created.id);
    const stuck = await ctx.client.imps.get({ name: 'dev' });

    await ctx.restartImpd();

    const restarted = await ctx.client.operations.get({ id: created.id });
    const stored = await readOperation(ctx.db, created.id);

    disk.isBusy = false;

    await waitFor(async () => {
      await ctx.imps.retryParked(new AbortController().signal);

      const operation = await readOperation(ctx.db, created.id);

      expect(operation?.state).toBe(row.state);
    });

    const last = await ctx.client.operations.get({ id: created.id });
    const imps = await ctx.listStates();

    expect({
      first: [first.operation.state, first.operation.error, first.operation.parked],
      restarted,
      isCleaning: stored?.state === 'running',
      last,
      stuck: [stuck.state, stuck.error],
      imps,
    }).toStrictEqual({
      first: [row.state, row.error, undefined],
      restarted: first.operation,
      isCleaning: true,
      last: { ...first.operation, revision: expect.any(Number) },
      stuck: ['error', 'the disk is busy'],
      imps: [],
    });
  },
);

test('it keeps the end of a create whose stuck clean-up a removal finishes', async () => {
  const disk = { isBusy: true };

  const ctx = await setupTest({
    createStorage: (dataDir) => {
      const storage = createXfsBackend({
        dataDir,
        run: runCommand,
        now: Date.now,
        cloneFile: () => Promise.reject(new Error('the copy stopped')),
      });

      return {
        ...storage,
        removeImpDisk: (id, kept) =>
          disk.isBusy
            ? Promise.reject(new Error('the disk is busy'))
            : storage.removeImpDisk(id, kept),
      };
    },
  });

  const created = await ctx.client.imps.startCreate({ name: 'dev' });

  await ctx.readEnded(created.id);

  await waitFor(() => {
    expect(ctx.impd.governed.operations.listParked()).toHaveLength(1);
  });

  disk.isBusy = false;

  await ctx.client.imps.remove({ name: 'dev' });

  const removed = await ctx.client.operations.get({ id: created.id });
  const imps = await ctx.listStates();

  expect([removed.state, removed.error, imps]).toStrictEqual([
    'failed',
    { code: 'CREATE_FAILED', message: 'the copy stopped' },
    [],
  ]);
});

test.each(['disk', 'cgroup'] as const)(
  'it gives the memory of a cancelled create back once its VM is gone, though its %s stays',
  async (kept) => {
    const booting = Promise.withResolvers<number>();
    const gate = Promise.withResolvers<undefined>();

    const busy = new Set<string>();

    const cgroups = createCpuCgroups({ root: '/nonexistent' });

    const ctx = await setupTest({
      env: { IMP_RAM_BUDGET_MIB: '900', IMP_BOOT_RESERVE_PERCENT: '100' },
      createStorage: (dataDir) => {
        const storage = createXfsBackend({
          dataDir,
          run: runCommand,
          now: Date.now,
          cloneFile: copyFile,
        });

        return {
          ...storage,
          removeImpDisk: (id, checkpoints) =>
            busy.has('disk')
              ? Promise.reject(new Error('the disk is busy'))
              : storage.removeImpDisk(id, checkpoints),
        };
      },
      cgroups: {
        ...cgroups,
        remove: (id) =>
          busy.has('cgroup') ? Promise.reject(new Error('the cgroup is busy')) : cgroups.remove(id),
      },
    });

    ctx.fake.hooks.onUp = async (vm) => {
      const group = readGroupRecord(buildTestVmPaths(ctx.dataDir, vm.impId));

      invariant(group?.vmm);

      ctx.fake.setOwner(group.vmm.pid, { uid: null, cgroup: null });
      booting.resolve(group.vmm.pid);

      await gate.promise;

      throw new Error('the guest could not start');
    };

    const created = await ctx.client.imps.startCreate({ name: 'dev', memoryMib: 512 });
    const pid = await booting.promise;

    await ctx.client.operations.cancel({ id: created.id });

    gate.resolve(undefined);

    const cancelled = await ctx.readEnded(created.id);
    const refused = await ctx.client.imps.startCreate({ name: 'early', memoryMib: 512 });
    const early = await ctx.readEnded(refused.id);

    ctx.fake.hooks.onUp = null;

    ctx.fake.setOwner(pid, { uid: process.getuid?.() ?? 0, cgroup: null });
    busy.add(kept);

    await waitFor(async () => {
      await ctx.imps.retryParked(new AbortController().signal);

      expect(ctx.fake.alive.has(pid)).toBeFalse();
    });

    const next = await ctx.client.imps.startCreate({ name: 'next', memoryMib: 512 });
    const booted = await ctx.readEnded(next.id);
    const states = await ctx.listStates();

    expect({
      cancelled: cancelled.operation.state,
      early: early.operation.error?.code,
      next: booted.operation.state,
      states,
    }).toStrictEqual({
      cancelled: 'cancelled',
      early: 'RAM_BUDGET_EXCEEDED',
      next: 'succeeded',
      states: [
        ['dev', 'error'],
        ['next', 'running'],
      ],
    });
  },
);

test.each(['oak', 'dev'] as const)(
  "it finishes the clean-up of dev, whose VM has ended, beside an unrecorded VM of oak on %s's socket",
  async (socket) => {
    const booting = Promise.withResolvers<number>();
    const gate = Promise.withResolvers<undefined>();
    const disk = { isBusy: true };

    const ctx = await setupTest({
      createStorage: (dataDir) => {
        const storage = createXfsBackend({
          dataDir,
          run: runCommand,
          now: Date.now,
          cloneFile: copyFile,
        });

        return {
          ...storage,
          removeImpDisk: (id, kept) =>
            disk.isBusy
              ? Promise.reject(new Error('the disk is busy'))
              : storage.removeImpDisk(id, kept),
        };
      },
    });

    const oak = await ctx.client.imps.startCreate({ name: 'oak' });

    await waitForOperation(ctx.client, oak.id);

    await ctx.client.imps.stop({ name: 'oak' });

    ctx.fake.hooks.onUp = async (vm) => {
      const group = readGroupRecord(buildTestVmPaths(ctx.dataDir, vm.impId));

      invariant(group?.vmm);

      ctx.fake.setOwner(group.vmm.pid, { uid: null, cgroup: null });
      booting.resolve(group.vmm.pid);

      await gate.promise;

      throw new Error('the guest could not start');
    };

    const created = await ctx.client.imps.startCreate({ name: 'dev' });
    const pid = await booting.promise;

    await ctx.client.operations.cancel({ id: created.id });

    gate.resolve(undefined);

    await ctx.readEnded(created.id);

    ctx.fake.setOwner(pid, { uid: process.getuid?.() ?? 0, cgroup: null });

    await waitFor(async () => {
      await ctx.imps.retryParked(new AbortController().signal);

      expect(ctx.fake.alive.has(pid)).toBeFalse();
    });

    invariant(oak.impID !== null && created.impID !== null);

    const ids = { oak: oak.impID, dev: created.impID };

    const stray = ctx.fake.spawnOrphan({
      paths: buildTestVmPaths(ctx.dataDir, ids[socket]),
      owner: { uid: null, cgroup: `/imps/${ids.oak}` },
    });

    disk.isBusy = false;

    await waitFor(async () => {
      await ctx.imps.retryParked(new AbortController().signal);

      const states = await ctx.listStates();

      expect(states).toStrictEqual([['oak', 'stopped']]);
    });

    expect(ctx.fake.alive.has(stray)).toBeTrue();
  },
);

test('it removes the imp of a failed create once its VM can be stopped', async () => {
  const ctx = await setupTest();

  ctx.fake.hooks.onUp = (vm) => {
    const group = readGroupRecord(buildTestVmPaths(ctx.dataDir, vm.impId));

    invariant(group?.vmm);

    ctx.fake.setOwner(group.vmm.pid, { uid: null, cgroup: null });

    return Promise.reject(new Error('the guest could not start'));
  };

  const created = await ctx.client.imps.startCreate({ name: 'dev' });
  const failed = await ctx.readEnded(created.id);

  const [pid] = [...ctx.fake.alive];

  invariant(pid !== undefined);

  ctx.fake.setOwner(pid, { uid: process.getuid?.() ?? 0, cgroup: null });

  await ctx.client.imps.remove({ name: 'dev' });

  const after = await ctx.client.operations.get({ id: created.id });
  const states = await ctx.listStates();
  const broken = await readBrokenInvariants(ctx, true);

  expect({ after, states, broken, alive: ctx.fake.alive.size }).toStrictEqual({
    after: failed.operation,
    states: [],
    broken: [],
    alive: 0,
  });

  await waitFor(async () => {
    const leases = await listSlotLeases(ctx.db);

    expect(leases).toBeEmpty();
  });
});

test('it stamps a same-size disk when sizing finishes after a boot setup failure', async () => {
  const grow = Promise.withResolvers<boolean>();
  const refused = Promise.withResolvers<undefined>();
  const startedAtMs = Date.UTC(2026, 5, 2);

  const ctx = await setupTest({
    frozenClockMs: startedAtMs,
    growFilesystem: () => grow.promise,
    boundaries: {
      host: {
        memoryLimit: {
          setGuestMib: () => {
            refused.resolve(undefined);
            throw new Error('the memory limit could not be set');
          },
        },
      },
    },
  });

  const created = await ctx.client.imps.startCreate({ name: 'dev', diskMib: 1024 });

  await refused.promise;

  ctx.advance(100);
  grow.resolve(true);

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

  const created = await ctx.client.imps.startCreate({ name: 'dev', diskMib: 1024 });

  await waitFor(
    () => {
      const parked = ctx.impd.governed.operations.listParked();

      expect(parked.map((entry) => entry.kind)).toStrictEqual(['vm.boot']);
    },
    { timeoutMs: 2000, label: 'the failed boot with its surviving VM' },
  );

  const [pid] = [...ctx.fake.alive];

  invariant(pid !== undefined);

  // A second stop could clean up the survivor now that its ownership is visible again.
  ctx.fake.setOwner(pid, { uid: process.getuid?.() ?? 0, cgroup: null });
  grow.resolve(true);

  const result = await ctx.readEnded(created.id);
  const saved = await readImpByName(ctx.db, 'dev');

  invariant(created.impID !== null && typeof saved?.vmId === 'string');

  const disk = await stat(buildImpPaths(ctx.dataDir, created.impID).disk);

  expect({
    operation: result.operation.error?.message,
    imp: [saved.state, saved.error, saved.diskBytes, saved.diskChangedAtMs],
    diskBytes: disk.size,
    survivor: ctx.fake.findPid(saved.vmId),
  }).toStrictEqual({
    operation: 'cannot verify VM ownership',
    imp: ['error', 'cannot verify VM ownership', 1024 ** 3, null],
    diskBytes: 1024 ** 3,
    survivor: pid,
  });
});

test('it removes the imp of a create that the RAM budget refuses', async () => {
  const ctx = await setupTest({ env: { IMP_RAM_BUDGET_MIB: '256' } });
  const created = await ctx.client.imps.startCreate({ name: 'dev', memoryMib: 512 });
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

  const created = await ctx.client.imps.startCreate({ name: 'dev' });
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

  const created = await ctx.client.imps.startCreate({ name: 'dev' });

  await cut.promise;

  await ctx.restartImpd();

  const ended = await waitForOperation(ctx.client, created.id);

  expect(ended.state).toBe('succeeded');

  invariant(created.impID !== null);

  const disk = await Bun.file(ctx.storage.resolveImpPaths(created.impID).disk).text();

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

  const created = await ctx.client.imps.startCreate({ name: 'dev' });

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
