import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { copyFile, link, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImpClient } from '@impz/client';
import { queueOperation, readOperation, readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { buildTimeSortedIds } from '@impz/shared/test-utils/build-time-sorted-ids';
import { openDatabaseFile } from '@impz/testing/stand-in/platform/open-database-file';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { toSettledResult } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { readImpById } from '../../../platform/db/list-imps';
import { joinImpTransaction, withImpTransaction } from '../../../platform/db/with-imp-transaction';
import { readCheckpointById } from '../../../test-utils/imp-ops/read-checkpoint-by-id';
import { getStubPid } from '../../../test-utils/imps/get-stub-pid';
import { waitForOutcome } from '../../../test-utils/imps/wait-for-outcome';
import { buildKillPoints } from '../../../test-utils/platform/build-kill-points';
import { buildOperationKiller } from '../../../test-utils/platform/build-operation-killer';
import { buildTransactionFailure } from '../../../test-utils/platform/build-transaction-failure';
import { readNextBootCause } from '../../../test-utils/platform/read-next-boot-cause';
import { buildStubCpuCgroups } from '../../../test-utils/vm/build-stub-cpu-cgroups';
import { buildTestVmPaths } from '../../../test-utils/vm/build-test-vm-paths';
import { readSleepMeta } from '../../../test-utils/vm/read-sleep-meta';
import { readGroupRecord } from '../../../vm/backends/firecracker/group-record';
import { usedMemoryFile } from '../../../vm/sleep/used-memory-file';
import { createXfsBackend } from '../../../vm/storage/create-xfs-backend';
import type { LoggedDatabase } from '../../events/open-imp-database';
import { readHeldArtifacts } from '../../files/artifacts/read-held-artifacts';
import { buildSleepTag } from '../../files/build-sleep-tag';
import { TEMPLATE_RESTORE_KIND, WakeParamsSchema } from '../load/wake-params';
import { BootParamsSchema, RESTORE_BOOT_KIND } from '../start/boot-params';
import { createRestoreOperation } from './create-restore-operation';

async function setupTest(options: Parameters<typeof startTestImpd>[1] = {}) {
  const stack = new AsyncDisposableStack();

  // In Bun, a cleanup arrow for either the stack or the gate retains the daemon until the file ends.
  onTestFinished(stack.disposeAsync.bind(stack));

  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  stack.defer(release.resolve);

  const harness = await startTestImpd(stack, {
    ...options,
    createStorage: (dataDir) => {
      const backend = createXfsBackend({
        dataDir,
        now: Date.now,
        run: runCommand,
        cloneFile: copyFile,
      });

      return {
        ...backend,
        stageDisk: async (work, files) => {
          const result = await backend.stageDisk(work, files);

          reached.resolve();

          await release.promise;

          return result;
        },
      };
    },
  });

  await harness.createTestImage('cedar');

  const target = { kind: 'name', name: 'larch' } as const;

  const imp = await harness.imps.createImp({ name: target.name, image: 'cedar' });

  const disk = harness.storage.resolveImpPaths(imp.id).disk;

  await Bun.write(disk, 'winter');

  const checkpoint = await harness.client.checkpoints.create({ name: target.name, label: 'saved' });
  const stored = await readCheckpointById(harness.db, checkpoint.id);

  invariant(stored);

  await Bun.write(disk, 'summer');

  const queue = async (
    before: 'running' | 'sleeping' | 'stopped' = 'running',
    needsNewIdentity = true,
  ) => {
    const queued = await withImpTransaction(harness.db, (trx, now) =>
      queueOperation(
        trx,
        createRestoreOperation().definition,
        {
          params: {
            checkpointId: checkpoint.id,
            storageKey: stored.storageKey,
            needsNewIdentity,
            before,
          },
          principal: 'owner',
          targetId: imp.id,
          retryKey: null,
          parentId: null,
          now,
        },
        buildTimeSortedIds(),
      ),
    );

    const id = queued.operationId;
    const stage = join(harness.dataDir, 'staging', `op-${id}`);

    return {
      harness,
      imp,
      disk,
      checkpoint,
      stage,
      id,
      target,
      readImp: () => readImpById(harness.db, imp.id),
      waitForEnd: (state: 'failed' | 'succeeded' | 'cancelled') =>
        waitFor(async () => {
          const operation = await readOperation(harness.db, id);

          expect(operation?.state).toBe(state);
        }),
      readBoots: async () => {
        const boots = await readOperationsOfKind(harness.db, RESTORE_BOOT_KIND);

        return boots.filter((operation) => operation.parentId === id);
      },
    };
  };

  const startPaused = async (env: Record<string, string> = {}) => {
    const ctx = await queue();

    await harness.restartImpd(undefined, { env });

    await reached.promise;

    return {
      ...ctx,
      release: () => {
        release.resolve();
      },
      runner: harness.impd.governed.operations,
    };
  };

  // makes each swap answer the same, and the first drops of the stage fail
  const failDisk = (swap: 'unsettled' | 'unchanged', failedDrops: number) => {
    const driver = harness.impd.disk;
    const dropStage = driver.dropStage;
    const drops = { count: 0 };

    spyOn(driver, 'swapDisk').mockResolvedValue({ kind: swap, why: 'the disk is busy' });

    spyOn(driver, 'dropStage').mockImplementation((work) => {
      drops.count += 1;

      return drops.count <= failedDrops
        ? Promise.reject(new Error('the stage is busy'))
        : dropStage(work);
    });

    return drops;
  };

  return {
    harness,
    target,
    queue,
    startPaused,
    failDisk,
    waitForTurn: () => harness.imps.withImp(target, () => Promise.resolve()),

    // the restore has the turn, and one call waits behind it
    waitForQueue: () =>
      waitFor(() => {
        expect(harness.imps.countTurnQueue(imp.id)).toBe(2);
      }),
    reached: reached.promise,
    release: () => {
      release.resolve();
    },
  };
}

test.each(['running', 'sleeping', 'stopped'] as const)(
  'it recovers a stored restore of a %s imp',
  async (before) => {
    const setup = await setupTest();

    if (before === 'sleeping') {
      await setup.harness.imps.sleepImp(setup.target);
    }

    if (before === 'stopped') {
      await setup.harness.imps.stopImp(setup.target);
    }

    const ctx = await setup.queue(before);

    setup.release();

    await ctx.harness.restartImpd();
    await ctx.waitForEnd('succeeded');

    const imp = await ctx.readImp();
    const boots = await ctx.readBoots();
    const bytes = await Bun.file(ctx.disk).text();
    const memory = await readSleepMeta(ctx.harness.db, ctx.imp.id);

    const stopped = before === 'stopped';
    const expected = stopped ? 'stopped' : 'running';
    const count = stopped ? 0 : 1;

    expect(imp).toMatchObject({ state: expected, diskBytes: 6, isDiskGrowPending: false });
    expect(boots).toHaveLength(count);
    expect(bytes).toBe('winter');
    expect(memory).toBeNull();

    if (stopped) {
      const cause = await readNextBootCause(ctx.harness.db, ctx.imp.id);

      expect(cause).toBe('restore');
      expect(imp?.isIdentityResetPending).toBe(true);
    }
  },
);

test.each(['swap', 'undo'] as const)(
  'it keeps the kernel fault hold after a failed %s boot',
  async (path) => {
    const directory = await mkdtemp(join(tmpdir(), 'restore-oops-'));

    onTestFinished(() => rm(directory, { recursive: true, force: true }));

    const files = {
      taintPath: join(directory, 'taint'),
      bootIdPath: join(directory, 'boot'),
      kmsgPath: join(directory, 'messages'),
      pidNamespacePath: join(directory, 'namespace'),
    };

    await Bun.write(files.taintPath, '0');
    await Bun.write(files.bootIdPath, '018d1322-8907-7ab9-b1ec-000001dcce63');

    const setup = await setupTest({ kernelFiles: files });
    const ctx = await setup.startPaused();

    if (path === 'undo') {
      await rm(ctx.stage, { recursive: true });
    }

    const fake = ctx.harness.fake;
    const hold = fake.holdCall('launch', 'after');

    onTestFinished(hold.release);

    ctx.release();

    await hold.reached;

    const children = await ctx.readBoots();

    const params = BootParamsSchema.parse(children[0]?.params);
    const pid = fake.findStartedPid(params.vmId);

    invariant(pid !== null);

    await Bun.write(files.taintPath, '128');

    fake.alive.delete(pid);
    hold.release();

    const expected = path === 'swap' ? 'succeeded' : 'failed';

    await ctx.waitForEnd(expected);

    const row = await ctx.readImp();

    expect(row).toMatchObject({
      state: 'error',
      vmId: null,
      hasOopsHold: true,
      oopsBootId: '018d1322-8907-7ab9-b1ec-000001dcce63',
    });

    await expect(ctx.harness.imps.startImp(ctx.target)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
  },
);

test.each(['running', 'sleeping'] as const)(
  'it writes restart rows with the stop of a %s imp',
  async (before) => {
    const outputs: string[] = [];

    const setup = await setupTest({
      boundaries: {
        stopParts: [
          {
            name: 'ledger',
            hooks: {
              beforeStop: (imp, notice) => {
                if (notice.how !== 'restart') {
                  return Promise.resolve(null);
                }

                return Promise.resolve(async (joined) => {
                  invariant(joined);

                  await joinImpTransaction(harness.db, joined, async (trx) => {
                    const stopped = await readImpById(trx, imp.id);
                    const [work] = await readOperationsOfKind(trx, 'imp.restore');

                    outputs.push(`${stopped?.state} during ${work?.currentStep}`);
                  });
                });
              },
            },
          },
        ],
      },
    });

    const harness = setup.harness;
    const target = { kind: 'name', name: 'larch' } as const;

    if (before === 'sleeping') {
      await harness.imps.sleepImp(target);
    }

    setup.release();

    await harness.client.checkpoints.restore({ name: target.name, checkpoint: 'saved' });

    const expected = before === 'running' ? 'stopped during halt' : 'stopped during swap';

    expect(outputs).toStrictEqual([expected]);
  },
);

test('it leaves the guest on its restored disk when its boot fails', async () => {
  const setup = await setupTest();
  const ctx = await setup.queue();

  setup.release();
  ctx.harness.fake.queue('boot', 'fail');

  await ctx.harness.restartImpd();
  await ctx.waitForEnd('succeeded');

  const imp = await ctx.readImp();
  const boots = await ctx.readBoots();

  expect(imp).toMatchObject({ state: 'error', vmId: null, isIdentityResetPending: true });
  expect(boots.map((boot) => boot.state)).toStrictEqual(['failed']);
});

test('it cancels before the halt and keeps the running VM', async () => {
  const setup = await setupTest();
  const ctx = await setup.startPaused();
  const before = await ctx.readImp();

  await ctx.runner.cancel(ctx.id);

  ctx.release();

  await ctx.waitForEnd('cancelled');

  const after = await ctx.readImp();
  const bytes = await Bun.file(ctx.disk).text();

  expect(after?.vmId).toBe(before?.vmId);
  expect(bytes).toBe('summer');
});

test('it opens while a restore goes on: the API answers, and a call on that imp waits', async () => {
  const setup = await setupTest();
  const ctx = await setup.startPaused();

  const client = createImpClient({ url: ctx.harness.url, token: TEST_TOKEN });

  const listed = await client.imps.list();

  const stopping = client.imps.stop({ name: ctx.target.name, waitSeconds: 25 });

  await waitFor(() => {
    expect(ctx.harness.imps.countTurnQueue(ctx.imp.id)).toBe(2);
  });

  const whileRestoring = await waitForOutcome(stopping, 200);

  ctx.release();

  await stopping;

  const operation = await readOperation(ctx.harness.db, ctx.id);
  const imp = await ctx.readImp();

  expect({
    listed: listed.map((each) => each.name),
    whileRestoring,
    restore: operation?.state,
    imp: imp?.state,
  }).toStrictEqual({
    listed: ['larch'],
    whileRestoring: 'hung',
    restore: 'succeeded',
    imp: 'stopped',
  });
});

test('it reboots the old disk if the stage disappears during halt', async () => {
  const setup = await setupTest();
  const ctx = await setup.startPaused();

  await rm(ctx.stage, { recursive: true });

  ctx.release();

  await ctx.waitForEnd('failed');

  const imp = await ctx.readImp();
  const bytes = await Bun.file(ctx.disk).text();
  const boots = await ctx.readBoots();

  expect(imp?.state).toBe('running');
  expect(bytes).toBe('summer');
  expect(boots).toHaveLength(1);
});

test('it refuses cancellation during the swap and retries a parked restore while idle', async () => {
  const setup = await setupTest();
  const ctx = await setup.startPaused();

  const swap = spyOn(ctx.harness.impd.disk, 'swapDisk');

  await rm(join(ctx.stage, 'inode'));

  ctx.release();

  await waitFor(() => {
    expect(ctx.runner.readParked(ctx.id)).not.toBeNull();
  });

  const answer = await ctx.runner.cancel(ctx.id);
  const imp = await ctx.readImp();

  expect(answer).toBe('TOO_LATE');
  expect(swap).toHaveBeenCalledTimes(3);
  expect(imp?.state).toBe('stopped');

  await link(join(ctx.stage, 'disk.ext4'), join(ctx.stage, 'inode'));

  ctx.harness.advance(60_000);

  await ctx.waitForEnd('succeeded');

  const after = await ctx.readImp();

  expect(after?.state).toBe('running');
});

test.each([
  { cause: 'a swap can’t settle', swap: 'unsettled', failedDrops: 0 },
  { cause: 'an undo fails', swap: 'unchanged', failedDrops: 3 },
] as const)('it gives the turn of a restore call back when $cause', async (row) => {
  const setup = await setupTest();

  const drops = setup.failDisk(row.swap, row.failedDrops);

  const restoring = toSettledResult(
    setup.harness.client.checkpoints.restore({ name: setup.target.name, checkpoint: 'saved' }),
  );

  await setup.reached;

  const waiting = toSettledResult(setup.waitForTurn());

  await setup.waitForQueue();

  setup.release();

  const answers = [
    await restoring,
    await waiting,
    await toSettledResult(setup.harness.client.imps.start({ name: setup.target.name })),
  ];

  const failed = drops.count;

  await setup.harness.client.imps.remove({ name: setup.target.name });

  const left = await setup.harness.client.imps.list();

  expect({ failed, answers, left }).toStrictEqual({
    failed: row.failedDrops,
    answers: Array.from({ length: 3 }, () => ({
      status: 'rejected',
      reason: expect.objectContaining({ code: 'PARKED' }),
    })),
    left: [],
  });
});

test.each([
  { cause: 'a swap can’t settle', swap: 'unsettled', failedDrops: 0 },
  { cause: 'an undo fails', swap: 'unchanged', failedDrops: 3 },
] as const)(
  'it gives the turn of a restore that a start goes on with back when $cause',
  async (row) => {
    const setup = await setupTest();
    const ctx = await setup.startPaused();

    const drops = setup.failDisk(row.swap, row.failedDrops);
    const waiting = toSettledResult(setup.waitForTurn());

    await setup.waitForQueue();

    ctx.release();

    const answers = [
      await waiting,
      await toSettledResult(setup.harness.client.imps.start({ name: setup.target.name })),
    ];

    const failed = drops.count;

    await setup.harness.client.imps.remove({ name: setup.target.name });

    const left = await setup.harness.client.imps.list();

    expect({ failed, answers, left }).toStrictEqual({
      failed: row.failedDrops,
      answers: Array.from({ length: 2 }, () => ({
        status: 'rejected',
        reason: expect.objectContaining({ code: 'PARKED' }),
      })),
      left: [],
    });
  },
);

test.each(['swap', 'boot', 'undo'] as const)(
  'it recovers after losing the %s reply without a second boot',
  async (boundary) => {
    const groups = buildStubCpuCgroups();

    const setup = await setupTest({ cgroups: groups.cgroups });
    const ctx = await setup.startPaused();

    const points = buildKillPoints((point) => point.kind === 'driver' && point.moment === 'after');
    const disk = ctx.harness.impd.disk;
    const swap = disk.swapDisk;
    const boot = ctx.harness.boots.bootVM;

    if (boundary === 'swap') {
      spyOn(disk, 'swapDisk').mockImplementation((id, work, mark) =>
        points.wrapCall('swap', () => swap(id, work, mark)),
      );
    } else {
      if (boundary === 'undo') {
        await rm(ctx.stage, { recursive: true });
      }

      spyOn(ctx.harness.boots, 'bootVM').mockImplementation((plan, lease) =>
        points.wrapCall('boot', () => boot(plan, lease)),
      );
    }

    points.arm();
    ctx.release();

    await points.stopped;

    const before = await ctx.readImp();

    expect(before?.state).toBe('stopped');

    await ctx.harness.restartImpd();

    const state = boundary === 'undo' ? 'failed' : 'succeeded';

    await ctx.waitForEnd(state);

    const boots = await ctx.readBoots();
    const imp = await ctx.readImp();
    const bytes = await Bun.file(ctx.disk).text();

    expect(boots).toHaveLength(1);
    expect(imp?.state).toBe('running');

    invariant(imp);

    const pid = getStubPid(ctx.harness.fake, imp);

    if (boundary !== 'swap') {
      expect(groups.calls).toContain(`adopt ${imp.id} ${String(pid)}`);
    }

    const expected = boundary === 'undo' ? 'summer' : 'winter';

    expect(bytes).toBe(expected);
  },
);

test('it abandons a parked restore and drops its stage on removal', async () => {
  const setup = await setupTest();
  const ctx = await setup.startPaused();

  await rm(join(ctx.stage, 'inode'));

  const stage = join(ctx.harness.dataDir, 'staging', `op-${ctx.id}`);

  expect(existsSync(stage)).toBe(true);

  ctx.release();

  await waitFor(() => {
    expect(ctx.runner.readParked(ctx.id)).not.toBeNull();
  });

  await ctx.harness.imps.destroyImp(ctx.target);
  await ctx.waitForEnd('failed');

  const imp = await ctx.readImp();

  expect(imp).toBeUndefined();
  expect(ctx.runner.listParked()).toBeEmpty();
  expect(existsSync(stage)).toBe(false);
});

test('it records a refusal before boot and leaves the restored disk stopped', async () => {
  const setup = await setupTest();

  const ctx = await setup.startPaused({
    IMP_RAM_BUDGET_MIB: '128',
    IMP_BOOT_RESERVE_PERCENT: '100',
  });

  ctx.release();

  await ctx.waitForEnd('succeeded');

  const imp = await ctx.readImp();
  const boots = await ctx.readBoots();

  expect(boots).toBeEmpty();
  expect(imp?.state).toBe('stopped');
  expect(imp?.error).toBeTruthy();
});

test.each(['ok', 'fail'] as const)(
  'it links a template restore that ends with %s and any kernel fallback',
  async (outcome) => {
    const setup = await setupTest({ env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' } });

    const harness = setup.harness;

    await harness.imps.createImp({ name: 'pine', image: 'cedar' });
    await harness.imps.bootTemplates?.stop();

    const ctx = await setup.startPaused();

    harness.fake.queue('restore', outcome);
    ctx.release();

    await ctx.waitForEnd('succeeded');

    const imp = await ctx.readImp();
    const boots = await ctx.readBoots();
    const templates = await readOperationsOfKind(harness.db, TEMPLATE_RESTORE_KIND);

    const expected = outcome === 'ok' ? 'succeeded' : 'failed';
    const count = outcome === 'ok' ? 0 : 1;

    expect(
      templates.filter((child) => child.parentId === ctx.id).map((child) => child.state),
    ).toStrictEqual([expected]);

    expect(boots).toHaveLength(count);
    expect(imp?.state).toBe('running');
  },
);

test('it boots the old disk when cancelled while the VM stops', async () => {
  const setup = await setupTest();
  const ctx = await setup.startPaused();

  const vms = ctx.harness.vms;
  const stop = vms.stopVm;
  const stopped = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();

  onTestFinished(() => {
    resume.resolve();
  });

  spyOn(vms, 'stopVm').mockImplementation(async (handle, options) => {
    await stop(handle, options);

    stopped.resolve();

    await resume.promise;
  });

  ctx.release();

  await stopped.promise;

  const cancellation = await ctx.runner.cancel(ctx.id);

  resume.resolve();

  await ctx.waitForEnd('cancelled');

  const imp = await ctx.readImp();
  const bytes = await Bun.file(ctx.disk).text();
  const boots = await ctx.readBoots();

  expect(cancellation).toBeUndefined();
  expect(imp?.state).toBe('running');
  expect(bytes).toBe('summer');
  expect(boots).toHaveLength(1);
});

test('it cancels the old-disk VM grant when dropping sleep memory fails before launch', async () => {
  const failure = buildTransactionFailure();

  const setup = await setupTest({ wrapDatabase: failure.wrap });
  const ctx = await setup.startPaused();

  const governor = ctx.harness.governor;
  const admit = governor.admit;

  const granted = spyOn(governor, 'admit').mockImplementation(async (request) => {
    await admit(request);

    failure.armRead('file_holds');
  });

  await rm(ctx.stage, { recursive: true });

  ctx.release();

  await ctx.waitForEnd('failed');

  const [boots, usage] = await Promise.all([ctx.readBoots(), governor.readUsage()]);

  expect(granted).toHaveBeenCalledOnce();
  expect(boots).toStrictEqual([]);
  expect(usage).toMatchObject({ usedMib: 0, reservedMib: 0 });
});

test('it leaves no survivor charge when occupied cgroup setup refuses the old-disk boot', async () => {
  const groups = buildStubCpuCgroups();
  let isOccupied = false;

  const setup = await setupTest({
    cgroups: { ...groups.cgroups, probeExclusive: () => !isOccupied },
  });

  const ctx = await setup.startPaused();

  const governor = ctx.harness.governor;
  const admit = governor.admit;

  const granted = spyOn(governor, 'admit').mockImplementation(async (request) => {
    await admit(request);

    isOccupied = true;
  });

  await rm(ctx.stage, { recursive: true });

  ctx.release();

  await ctx.waitForEnd('failed');

  const [imp, boots, usage] = await Promise.all([
    ctx.readImp(),
    ctx.readBoots(),
    governor.readUsage(),
  ]);

  const request = granted.mock.calls[0]?.[0];

  invariant(request);

  expect(granted).toHaveBeenCalledOnce();
  expect(ctx.harness.vms.probeVmGone(ctx.imp.id, request.vmId)).toBeFalse();
  expect(boots).toStrictEqual([]);
  expect(imp).toMatchObject({ state: 'error', vmId: null });
  expect(imp?.error).toContain('occupied cgroup');
  expect(usage).toMatchObject({ usedMib: 0, reservedMib: 0 });
});

test('it keeps both errors if the old disk cannot boot after an unchanged swap', async () => {
  const setup = await setupTest();
  const ctx = await setup.startPaused();

  await rm(ctx.stage, { recursive: true });

  ctx.harness.fake.queue('boot', 'fail');
  ctx.release();

  await ctx.waitForEnd('failed');

  const imp = await ctx.readImp();

  expect(imp?.state).toBe('error');
  expect(imp?.error).toContain('missing or replaced disk stage');
  expect(imp?.error).toContain('boot failed');
});

test('it keeps sleeping memory when the disk swap leaves the old disk in place', async () => {
  const setup = await setupTest();

  await setup.harness.imps.sleepImp(setup.target);

  const ctx = await setup.queue('sleeping');
  const memory = await readSleepMeta(ctx.harness.db, ctx.imp.id);

  await ctx.harness.restartImpd();

  await setup.reached;
  await rm(ctx.stage, { recursive: true });

  setup.release();

  await ctx.waitForEnd('failed');

  const imp = await ctx.readImp();
  const after = await readSleepMeta(ctx.harness.db, ctx.imp.id);

  expect(imp?.state).toBe('sleeping');
  expect(memory).not.toBeNull();
  expect(after).toStrictEqual(memory);

  const tagged = await ctx.harness.artifacts.readTagged(buildSleepTag(ctx.imp.id));

  invariant(tagged);

  const file = await ctx.harness.storage.openPart(tagged.storageKey, 'mem');

  expect(usedMemoryFile.probe(file)).toBe(false);
});

test('it leaves the disk and the VM alone when a VM survives the halt', async () => {
  const setup = await setupTest();
  const ctx = await setup.startPaused();
  const before = await ctx.readImp();

  ctx.harness.fake.queue('stop', 'fail');
  ctx.release();

  await ctx.waitForEnd('failed');

  const imp = await ctx.readImp();
  const bytes = await Bun.file(ctx.disk).text();
  const boots = await ctx.readBoots();

  expect(imp?.vmId).toBe(before?.vmId);
  expect(imp?.state).toBe('error');
  expect(bytes).toBe('summer');
  expect(boots).toBeEmpty();

  await expect(
    ctx.harness.client.checkpoints.restore({ name: ctx.target.name, checkpoint: 'saved' }),
  ).rejects.toMatchObject({ code: 'VM_ALIVE' });
});

test('it never launches again when impd dies after the child spawned and the guest exits', async () => {
  const setup = await setupTest();
  const ctx = await setup.startPaused();

  const fake = ctx.harness.fake;
  const launches: string[] = [];

  fake.setPace((step) => {
    launches.push(step);

    return Promise.resolve();
  });

  const hold = fake.holdCall('launch', 'after');

  onTestFinished(hold.release);

  ctx.release();

  await hold.reached;

  const children = await ctx.readBoots();

  const params = BootParamsSchema.parse(children[0]?.params);
  const pid = fake.findStartedPid(params.vmId);

  invariant(pid !== null);

  fake.alive.delete(pid);

  await ctx.harness.restartImpd();

  hold.release();

  await ctx.waitForEnd('succeeded');

  const imp = await ctx.readImp();
  const boots = await ctx.readBoots();

  expect(boots.map((child) => child.state)).toStrictEqual(['failed']);
  expect(launches.filter((step) => step === 'boot')).toHaveLength(1);
  expect(imp?.state).toBe('error');
});

test('it parks the restore behind a surviving template guest, then boots once when the guest is gone', async () => {
  const setup = await setupTest({ env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' } });

  const harness = setup.harness;

  await harness.imps.createImp({ name: 'pine', image: 'cedar' });
  await harness.imps.bootTemplates?.stop();

  const ctx = await setup.startPaused();

  harness.fake.queue('claim', 'fail');
  harness.fake.queue('restoreKill', 'fail');
  ctx.release();

  await waitFor(() => {
    expect(ctx.runner.readParked(ctx.id)).not.toBeNull();
  });

  const children = await readOperationsOfKind(harness.db, TEMPLATE_RESTORE_KIND);

  const child = children.find((work) => work.parentId === ctx.id);

  invariant(child);

  const params = WakeParamsSchema.parse(child.params);
  const pid = harness.fake.findStartedPid(params.vmId);

  invariant(pid !== null);

  const before = await ctx.readBoots();

  expect(before).toBeEmpty();
  expect(ctx.runner.listParked().find((work) => work.id === ctx.id)?.canRetry).toBe(false);

  await expect(harness.imps.stopImp(ctx.target)).rejects.toMatchObject({
    code: 'PARKED',
    data: {
      operationId: ctx.id,
      why: 'Recovery must finish the child boot before the restore can continue.',
    },
  });

  harness.fake.alive.delete(pid);
  harness.advance(60_000);

  await waitFor(() => {
    expect(ctx.runner.readParked(child.id)).toBeNull();
  });

  await waitFor(() => {
    expect(ctx.runner.listParked().find((work) => work.id === ctx.id)?.canRetry).toBe(true);
  });

  harness.advance(60_000);

  await ctx.waitForEnd('succeeded');

  const imp = await ctx.readImp();
  const boots = await ctx.readBoots();

  expect(boots.map((boot) => boot.state)).toStrictEqual(['succeeded']);
  expect(imp?.state).toBe('running');
});

test('it keeps the disk and sleep tag together across a rollback of the swap commit', async () => {
  const killer = buildOperationKiller({
    step: { kind: 'imp.restore', name: 'swap' },
    stopAt: 1,
    moment: 'before-commit',
  });

  const setup = await setupTest({ wrapDatabase: killer.wrap });

  await setup.harness.imps.sleepImp(setup.target);

  const ctx = await setup.queue('sleeping');

  await ctx.harness.restartImpd();

  setup.release();

  await killer.stopped;

  const during = await ctx.readImp();
  const memory = await readSleepMeta(ctx.harness.db, ctx.imp.id);

  expect(during?.state).toBe('sleeping');
  expect(memory).not.toBeNull();

  await ctx.harness.restartImpd();
  await ctx.waitForEnd('succeeded');

  const after = await ctx.readImp();
  const spent = await readSleepMeta(ctx.harness.db, ctx.imp.id);

  expect(after?.state).toBe('running');
  expect(spent).toBeNull();
});

test('it clears the old guest’s snapshot folder and keeps what the restored guest writes there', async () => {
  const setup = await setupTest();
  const ctx = await setup.startPaused();

  const hold = ctx.harness.fake.holdCall('launch', 'after');

  onTestFinished(hold.release);

  const folder = ctx.harness.storage.resolveImpPaths(ctx.imp.id).snapshotDir;

  await Bun.write(join(folder, 'mem.old'), 'old guest');

  ctx.release();

  await hold.reached;

  const left = existsSync(folder);

  await Bun.write(join(folder, 'mem.touched'), 'restored guest');

  hold.release();

  await ctx.waitForEnd('succeeded');

  const kept = await readdir(folder);

  expect({ left, kept }).toStrictEqual({ left: false, kept: ['mem.touched'] });
});

test('it logs a failed cleanup after the swap and still completes the restore', async () => {
  const setup = await setupTest();
  const ctx = await setup.startPaused();

  const hold = ctx.harness.fake.holdCall('launch', 'after');

  onTestFinished(hold.release);

  ctx.release();

  await hold.reached;
  await rename(ctx.stage, `${ctx.stage}-moved`);

  await Bun.write(ctx.stage, 'blocked');

  hold.release();

  await ctx.waitForEnd('succeeded');

  const after = await ctx.readImp();

  expect(after?.state).toBe('running');
  expect(ctx.runner.readParked(ctx.id)).toBeNull();

  expect(ctx.harness.logs.some((line) => line.includes('invalid disk staging directory'))).toBe(
    true,
  );
});

test.each([
  { template: false, reset: true, reply: 'ok', pending: false },
  { template: false, reset: true, reply: undefined, pending: true },
  { template: false, reset: false, reply: 'ok', pending: false },
  { template: true, reset: true, reply: 'ok', pending: false },
  { template: true, reset: true, reply: undefined, pending: true },
  { template: true, reset: false, reply: 'ok', pending: false },
] as const)(
  'it requests identity reset $reset on template $template and respects the reply $reply',
  async (row) => {
    const setup = await setupTest({
      env: { IMP_BOOT_TEMPLATES: String(row.template), IMP_GUEST_NETNS: 'true' },
    });

    const harness = setup.harness;

    if (row.template) {
      await harness.imps.createImp({ name: 'pine', image: 'cedar' });
      await harness.imps.bootTemplates?.stop();
    }

    harness.fake.setIdentityReset(row.reply);

    const ctx = await setup.queue('running', row.reset);

    await harness.restartImpd();

    setup.release();

    await ctx.waitForEnd('succeeded');

    const boot = row.template ? harness.fake.restores.at(-1) : harness.fake.boots.at(-1);

    const imp = await ctx.readImp();

    expect(boot).toMatchObject({ hostname: 'larch', isIdentityReset: row.reset });
    expect(imp?.isIdentityResetPending).toBe(row.pending);
  },
);

test('it counts elapsed time since the durable start once in the swap event', async () => {
  const setup = await setupTest({ frozenClockMs: 1_800_000_000_000 });
  const ctx = await setup.startPaused();

  ctx.harness.advance(329);
  ctx.release();

  await ctx.waitForEnd('succeeded');

  const logged = await ctx.harness.db.log.readAfter(0, 500);

  invariant(logged.kind === 'events');

  const restored = logged.events.flatMap((event) =>
    event.ev === 'ImpChanged' && event.reason === 'restored' ? [event.detail] : [],
  );

  expect(restored).toStrictEqual([
    {
      trigger: ctx.checkpoint.id,
      durationMs: 329,
      steps: { stage: 329, halt: 0, swap: 0 },
    },
  ]);
});

test('it marks the sleeping memory before the disk moves', async () => {
  const setup = await setupTest();

  await setup.harness.imps.sleepImp(setup.target);

  const ctx = await setup.queue('sleeping');

  await ctx.harness.restartImpd();

  await setup.reached;

  const tagged = await ctx.harness.artifacts.readTagged(buildSleepTag(ctx.imp.id));

  invariant(tagged);

  const file = await ctx.harness.storage.openPart(tagged.storageKey, 'mem');

  const disk = ctx.harness.impd.disk;
  const swap = disk.swapDisk;
  const points = buildKillPoints((point) => point.kind === 'driver' && point.moment === 'before');

  spyOn(disk, 'swapDisk').mockImplementation((id, work, mark) =>
    points.wrapCall('swap', () => swap(id, work, mark)),
  );

  points.arm();
  setup.release();

  await points.stopped;

  const bytes = await Bun.file(ctx.disk).text();

  expect(bytes).toBe('summer');
  expect(usedMemoryFile.probe(file)).toBe(true);

  await ctx.harness.restartImpd();
  await ctx.waitForEnd('succeeded');
});

test.each(['boot', 'clear'] as const)(
  'it records the lost guest after %s commits and before the restore ends',
  async (name) => {
    const killer = buildOperationKiller({
      step: { kind: 'imp.restore', name },
      stopAt: 1,
      moment: 'after-commit',
    });

    const setup = await setupTest({ wrapDatabase: killer.wrap });
    const ctx = await setup.startPaused();

    ctx.release();

    await killer.stopped;

    const work = await readOperation(ctx.harness.db, ctx.id);

    expect(work?.state).toBe('running');
    expect(work?.steps.find((step) => step.name === name)?.state).toBe('succeeded');

    const guest = await ctx.readImp();

    invariant(guest);

    ctx.harness.fake.alive.delete(getStubPid(ctx.harness.fake, guest));

    await ctx.harness.restartImpd();
    await ctx.waitForEnd('succeeded');

    const imp = await ctx.readImp();
    const bytes = await Bun.file(ctx.disk).text();

    expect(imp?.state).toBe('error');
    expect(imp?.error).toContain('restored guest exited');
    expect(bytes).toBe('winter');
  },
);

test('it adopts the boot when reading the finished child fails once', async () => {
  const failure = buildTransactionFailure();

  const setup = await setupTest({ wrapDatabase: failure.wrap });
  const ctx = await setup.startPaused();

  const hold = ctx.harness.fake.holdCall('waitForGuest', 'after');

  onTestFinished(hold.release);

  ctx.release();

  await hold.reached;

  failure.armRead('operations');
  hold.release();

  await ctx.waitForEnd('succeeded');

  const imp = await ctx.readImp();
  const boots = await ctx.readBoots();

  const child = BootParamsSchema.parse(boots[0]?.params);

  expect(imp).toMatchObject({ state: 'running', vmId: child.vmId });
  expect(boots).toHaveLength(1);
});

test('it protects a restore whose next runner transaction fails until retry', async () => {
  const failure = buildTransactionFailure();

  const setup = await setupTest({ wrapDatabase: failure.wrap });
  const ctx = await setup.startPaused();

  failure.arm();
  ctx.release();

  await waitFor(() => {
    expect(ctx.runner.readParked(ctx.id)).not.toBeNull();
  });

  await expect(ctx.harness.imps.stopImp(ctx.target)).rejects.toMatchObject({ code: 'PARKED' });

  ctx.harness.advance(60_000);

  await ctx.waitForEnd('succeeded');
});

test('it parks the child too when its runner fails and resumes it before the parent', async () => {
  const failure = buildTransactionFailure();

  const setup = await setupTest({ wrapDatabase: failure.wrap });
  const ctx = await setup.startPaused();

  const hold = ctx.harness.fake.holdCall('launch', 'after');

  onTestFinished(hold.release);

  ctx.release();

  await hold.reached;

  failure.arm();
  hold.release();

  await waitFor(() => {
    expect(ctx.runner.readParked(ctx.id)).not.toBeNull();
  });

  const [child] = await ctx.readBoots();

  invariant(child);

  expect(ctx.runner.readParked(child.id)).not.toBeNull();

  ctx.harness.advance(60_000);

  await waitFor(() => {
    expect(ctx.runner.listParked().find((entry) => entry.id === ctx.id)?.canRetry).toBe(true);
  });

  ctx.harness.advance(60_000);

  await ctx.waitForEnd('succeeded');

  const imp = await ctx.readImp();

  expect(imp?.state).toBe('error');
});

test.each(['queued', 'running'] as const)(
  'it launches nothing under a lost RAM admission when launch was %s',
  async (state) => {
    const killer = buildOperationKiller({
      step: { kind: RESTORE_BOOT_KIND, name: 'launch', state },
      stopAt: 1,
      moment: 'after-commit',
    });

    const setup = await setupTest({ wrapDatabase: killer.wrap });
    const ctx = await setup.startPaused();

    const launches: string[] = [];

    ctx.harness.fake.setPace((step) => {
      launches.push(step);

      return Promise.resolve();
    });

    ctx.release();

    await killer.stopped;

    await ctx.harness.restartImpd();
    await ctx.waitForEnd('succeeded');

    const current = await ctx.readImp();
    const children = await ctx.readBoots();

    const expected = state === 'queued' ? 'stopped' : 'error';

    expect(children.map((child) => child.state)).toStrictEqual(['failed']);
    expect(current?.state).toBe(expected);
    expect(launches).not.toContain('boot');
  },
);

test('it lets go of the template when its completed guest is gone before the parent resumes', async () => {
  const killer = buildOperationKiller({
    step: { kind: TEMPLATE_RESTORE_KIND, name: 'claimGuest' },
    stopAt: 1,
    moment: 'after-commit',
  });

  const setup = await setupTest({
    env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' },
    wrapDatabase: killer.wrap,
  });

  const harness = setup.harness;

  await harness.imps.createImp({ name: 'pine', image: 'cedar' });
  await harness.imps.bootTemplates?.stop();

  const ctx = await setup.startPaused();

  ctx.release();

  await killer.stopped;

  const templates = await readOperationsOfKind(harness.db, TEMPLATE_RESTORE_KIND);

  const child = templates.find((work) => work.parentId === ctx.id);

  invariant(child);

  const params = WakeParamsSchema.parse(child.params);

  const before = await readHeldArtifacts(harness.db, `imp:${ctx.imp.id}`, 'boot-template');

  const pid = harness.fake.findStartedPid(params.vmId);

  invariant(pid !== null);

  harness.fake.alive.delete(pid);

  await harness.restartImpd();
  await ctx.waitForEnd('succeeded');

  const after = await readHeldArtifacts(harness.db, `imp:${ctx.imp.id}`, 'boot-template');
  const imp = await ctx.readImp();

  expect(before).toHaveLength(1);
  expect(after).toBeEmpty();
  expect(imp?.state).toBe('error');
});

test('it never wakes old memory over the replacement disk after restoring a pre-queue database', async () => {
  const prior: { db?: LoggedDatabase } = {};

  const setup = await setupTest({ wrapDatabase: (db) => prior.db ?? db });

  await setup.harness.imps.sleepImp(setup.target);

  const bytes = setup.harness.db.sqlite.serialize();

  const ctx = await setup.queue('sleeping');

  await ctx.harness.restartImpd();

  await setup.reached;

  const disk = ctx.harness.impd.disk;
  const swap = disk.swapDisk;
  const points = buildKillPoints((point) => point.kind === 'driver' && point.moment === 'after');

  spyOn(disk, 'swapDisk').mockImplementation((id, work, mark) =>
    points.wrapCall('swap', () => swap(id, work, mark)),
  );

  points.arm();
  setup.release();

  await points.stopped;

  const copy = join(ctx.harness.dataDir, 'sleeping.sqlite');

  await Bun.write(copy, bytes);

  const restored = await openDatabaseFile(copy, ctx.harness.now);

  onTestFinished(() => restored.destroy());

  prior.db = restored;

  await ctx.harness.restartImpd();

  const imp = await readImpById(restored, ctx.imp.id);
  const memory = await readSleepMeta(restored, ctx.imp.id);
  const replacement = await Bun.file(ctx.disk).text();
  const operation = await readOperation(restored, ctx.id);

  expect(operation).toBeNull();
  expect(imp?.state).toBe('stopped');
  expect(memory).toBeNull();
  expect(replacement).toBe('winter');
});

test('it releases an interrupted template before fallback admission refuses to boot', async () => {
  const killer = buildOperationKiller({
    step: { kind: TEMPLATE_RESTORE_KIND, name: 'claimGuest', state: 'failed' },
    stopAt: 1,
    moment: 'after-commit',
  });

  const setup = await setupTest({
    env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' },
    wrapDatabase: killer.wrap,
  });

  const harness = setup.harness;

  await harness.imps.createImp({ name: 'pine', image: 'cedar' });
  await harness.imps.bootTemplates?.stop();

  const ctx = await setup.startPaused();

  harness.fake.queue('claim', 'fail');
  ctx.release();

  await killer.stopped;

  const before = await readHeldArtifacts(harness.db, `imp:${ctx.imp.id}`, 'boot-template');

  await harness.restartImpd(undefined, {
    env: { IMP_RAM_BUDGET_MIB: '128', IMP_BOOT_RESERVE_PERCENT: '100' },
  });

  await ctx.waitForEnd('succeeded');

  const after = await readHeldArtifacts(harness.db, `imp:${ctx.imp.id}`, 'boot-template');
  const imp = await ctx.readImp();

  expect(before).toHaveLength(1);
  expect(after).toBeEmpty();
  expect(imp?.state).toBe('stopped');
  expect(imp?.error).toBeTruthy();
});

test('it records a guest exit during cleanup without a restart', async () => {
  const setup = await setupTest();
  const ctx = await setup.startPaused();

  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  onTestFinished(() => {
    release.resolve();
  });

  const disk = ctx.harness.impd.disk;
  const drop = disk.dropStage;

  spyOn(disk, 'dropStage').mockImplementation(async (work) => {
    entered.resolve();

    await release.promise;
    await drop(work);
  });

  ctx.release();

  await entered.promise;

  const guest = await ctx.readImp();

  invariant(guest);

  ctx.harness.fake.alive.delete(getStubPid(ctx.harness.fake, guest));
  release.resolve();

  await ctx.waitForEnd('succeeded');

  const imp = await ctx.readImp();
  const bytes = await Bun.file(ctx.disk).text();

  expect(imp).toMatchObject({ state: 'error', vmId: null });
  expect(imp?.error).toContain('restored guest exited');
  expect(bytes).toBe('winter');
});

test('it uses ordinary liveness repair for a guest lost after the restore ended', async () => {
  const setup = await setupTest();
  const ctx = await setup.startPaused();

  ctx.release();

  await ctx.waitForEnd('succeeded');

  const guest = await ctx.readImp();

  invariant(guest);

  ctx.harness.fake.alive.delete(getStubPid(ctx.harness.fake, guest));

  await ctx.harness.restartImpd();

  const imp = await ctx.readImp();

  expect(imp?.state).toBe('stopped');
});

test('it keeps an abandoned restore child charged and out of the sweep until removal can stop it', async () => {
  const cut = buildOperationKiller({
    step: { kind: 'imp.remove', name: 'stop', state: 'queued' },
    stopAt: 1,
    moment: 'after-commit',
  });

  const setup = await setupTest({
    env: { IMP_BOOT_TEMPLATES: 'true', IMP_GUEST_NETNS: 'true' },
    wrapDatabase: cut.wrap,
  });

  const harness = setup.harness;

  await harness.imps.createImp({ name: 'pine', image: 'cedar' });
  await harness.imps.bootTemplates?.stop();

  const ctx = await setup.startPaused();

  harness.fake.queue('claim', 'fail');
  harness.fake.queue('restoreKill', 'fail');
  ctx.release();

  await waitFor(() => {
    expect(ctx.runner.readParked(ctx.id)).not.toBeNull();
  });

  const children = await readOperationsOfKind(harness.db, TEMPLATE_RESTORE_KIND);

  const child = children.find((work) => work.parentId === ctx.id);

  invariant(child);

  const params = WakeParamsSchema.parse(child.params);
  const pid = harness.fake.findStartedPid(params.vmId);

  invariant(pid !== null);

  const before = await ctx.readImp();

  invariant(before);

  expect(before.vmId).not.toBe(params.vmId);

  await Promise.race([cut.stopped, harness.client.imps.remove({ name: ctx.target.name })]);

  expect(existsSync(ctx.stage)).toBeTrue();

  const [work] = await readOperationsOfKind(harness.db, 'imp.remove');

  invariant(work);

  expect(work.params).toMatchObject({
    stages: [ctx.id],
    vmIds: expect.arrayContaining([params.vmId]),
  });

  await harness.restartImpd();

  await waitFor(() => {
    expect(harness.impd.governed.operations.readParked(work.id)).not.toBeNull();
  });

  const blocked = await readOperation(harness.db, work.id);
  const parked = await ctx.readImp();

  const group = readGroupRecord(buildTestVmPaths(harness.dataDir, ctx.imp.id));

  const inventory = await harness.impd.governed.readVmInventory();
  const held = await harness.governor.readUsage();

  expect(blocked?.currentStep).toBe('stop');
  expect(parked).toStrictEqual(before);
  expect(group).toMatchObject({ vmId: params.vmId, vmm: { pid } });

  expect(inventory.filter((vm) => vm.imp?.id === before.id)).toStrictEqual([
    {
      vmID: params.vmId,
      imp: before,
      ramMib: before.maxMemoryMib,
      isSurvivor: true,
      pages: 'host',
    },
  ]);

  expect(harness.fake.alive.has(pid)).toBeTrue();
  expect(existsSync(ctx.disk)).toBeTrue();
  expect(existsSync(ctx.stage)).toBeTrue();

  harness.fake.alive.delete(pid);
  harness.advance(60_000);

  await waitFor(async () => {
    const done = await readOperation(harness.db, work.id);

    expect(done?.state).toBe('succeeded');
  });

  const released = await harness.governor.readUsage();
  const gone = await ctx.readImp();
  const finalInventory = await harness.impd.governed.readVmInventory();

  expect(held.usedMib - released.usedMib).toBe(before.maxMemoryMib);
  expect(finalInventory.some((vm) => vm.vmID === params.vmId)).toBeFalse();
  expect(gone).toBeUndefined();
  expect(existsSync(ctx.disk)).toBeFalse();
  expect(existsSync(ctx.stage)).toBeFalse();
});
