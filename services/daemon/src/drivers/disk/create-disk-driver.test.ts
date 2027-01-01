import { expect, test } from 'bun:test';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runChecked } from '@impz/shared/commands/run-checked';
import { toTagged } from '@zgeoff/std';
import invariant from 'tiny-invariant';
import type { WorkID } from '../../core/drivers/disk/types';
import { DISK_ID, FILES_ID, WORK_ID } from '../../test-utils/drivers/constants';
import { createDiskFixture } from '../../test-utils/drivers/create-disk-fixture';
import { createFixtureStorage } from '../../test-utils/drivers/create-fixture-storage';
import { DISK_CALLS } from '../../test-utils/drivers/disk-calls';
import { diskContract } from '../../test-utils/drivers/disk-contract';
import { toStageKey } from '../../vm/storage/to-stage-key';
import { createZfsCommands } from '../../vm/storage/zfs/zfs-commands';
import { createDiskDriver } from './create-disk-driver';

async function setupTest(kind: 'xfs' | 'stub-zfs', fixture: 'stand-in' | 'stub-zfs') {
  const ctx = await createDiskFixture(fixture);

  const controller = new AbortController();

  const reached = Promise.withResolvers<AbortSignal>();
  const limits: number[] = [];

  const backend = createFixtureStorage({ ...ctx.resource, kind }, (argv, options) => {
    if (argv[0] !== 'cp' && argv[1] !== 'snapshot') {
      return ctx.command(argv, options);
    }

    const signal = options?.signal;

    invariant(signal);

    reached.resolve(signal);

    return new Promise((resolve) => {
      signal.addEventListener(
        'abort',
        () => {
          resolve({ exitCode: 1, stdout: '', stderr: 'aborted' });
        },
        { once: true },
      );
    });
  });

  const driver = createDiskDriver(backend, ctx.command, (timeoutMs) => {
    limits.push(timeoutMs);

    return controller.signal;
  });

  await backend.createImpDisk(DISK_ID, { kind: 'empty' });

  return { driver, controller, reached, limits };
}

test.each(['stand-in', 'stub-zfs'] as const)(
  'it keeps the first disk clone across a kill without sharing later writes on %s',
  async (kind) => {
    await diskContract.checkClone(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it preserves a grown disk on replay and refuses to shrink it on %s',
  async (kind) => {
    await diskContract.checkGrowth(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it reuses a completed capture after the guest changes the disk on %s',
  async (kind) => {
    await diskContract.checkCapture(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it finds committed disk files after a kill on %s',
  async (kind) => {
    await diskContract.checkCommit(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it repeats file removal after a kill on %s',
  async (kind) => {
    await diskContract.checkRemoval(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it repeats disk removal after a kill and keeps the files it was cloned from on %s',
  async (kind) => {
    await diskContract.checkDiskRemoval(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it finds the files of an open sleep stage again after a kill on %s',
  async (kind) => {
    await diskContract.checkSleepStage(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it keeps the disk, the saved files and open work through a start that follows a kill on %s',
  async (kind) => {
    await diskContract.checkStart(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it repeats a sweep after a kill and keeps every live name on %s',
  async (kind) => {
    await diskContract.checkSweep(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it repeats markMemoryUsed beside saved memory after a kill on %s',
  async (kind) => {
    await diskContract.checkMemoryMark(kind, 'markMemoryUsed');
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it repeats clearMemoryMark beside saved memory after a kill on %s',
  async (kind) => {
    await diskContract.checkMemoryMark(kind, 'clearMemoryMark');
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it repeats resolveDisk after a kill with a missing disk and a used memory mark on %s',
  async (kind) => {
    await diskContract.checkRead(kind, 'resolveDisk');
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it repeats readDiskBytes after a kill with a missing disk and a used memory mark on %s',
  async (kind) => {
    await diskContract.checkRead(kind, 'readDiskBytes');
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it repeats isMemoryUsed after a kill with a missing disk and a used memory mark on %s',
  async (kind) => {
    await diskContract.checkRead(kind, 'isMemoryUsed');
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it repeats readRoom after a kill with a missing disk and a used memory mark on %s',
  async (kind) => {
    await diskContract.checkRead(kind, 'readRoom');
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it retains every live name and a checkpoint pinned after its imp let go on %s',
  async (kind) => {
    await diskContract.checkRetention(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it captures a frozen guest while another removal waits on %s',
  async (kind) => {
    await diskContract.checkParallelCapture(kind);
  },
);

test('it refuses to rename the fetched file of an unrelated ZFS dataset', async () => {
  const ctx = await createDiskFixture('stub-zfs');

  const storage = ctx.driver.storage;

  await storage.createImpDisk(DISK_ID, { kind: 'empty' });

  const disk = ctx.driver.resolveDisk(DISK_ID);

  writeFileSync(disk, 'original');

  await storage.writeArtifactTree(FILES_ID, (directory) => {
    writeFileSync(join(directory, 'disk.ext4'), 'source');

    return Promise.resolve();
  });

  await expect(ctx.driver.createDisk(DISK_ID, FILES_ID)).rejects.toThrow('is not a clone');

  expect(readFileSync(disk, 'utf8')).toBe('original');
});

test('it preserves both files when a fetched ZFS clone already has a root disk', async () => {
  const ctx = await createDiskFixture('stub-zfs');

  await ctx.driver.storage.writeArtifactTree(FILES_ID, (directory) => {
    writeFileSync(join(directory, 'disk.ext4'), 'fetched');
    writeFileSync(join(directory, 'rootfs.ext4'), 'existing');

    return Promise.resolve();
  });

  await expect(ctx.driver.createDisk(DISK_ID, FILES_ID)).rejects.toThrow('ambiguous disk files');

  expect(readFileSync(ctx.driver.resolveDisk(DISK_ID), 'utf8')).toBe('existing');
});

test.each([
  { kind: 'xfs', fixture: 'stand-in' },
  { kind: 'stub-zfs', fixture: 'stub-zfs' },
] as const)('it aborts a stalled capture command on $kind before thaw', async (row) => {
  const ctx = await setupTest(row.kind, row.fixture);

  const capture = ctx.driver.captureDisk(DISK_ID, WORK_ID);

  const signal = await ctx.reached.promise;

  ctx.controller.abort(new Error('capture expired'));

  await expect(capture).rejects.toThrow('capture expired');

  expect(ctx.limits).toStrictEqual([8000]);
  expect(signal.aborted).toBeTrue();
});

test('it rejects an expired disk read without treating the disk as missing', async () => {
  const ctx = await createDiskFixture('stand-in');

  const controller = new AbortController();

  const driver = createDiskDriver(ctx.driver.storage, ctx.command, () => controller.signal);
  const reading = driver.readDiskBytes(DISK_ID);

  controller.abort(new Error('read expired'));

  await expect(reading).rejects.toThrow('read expired');
});

test('it never shrinks a disk when another grow finishes between the read and the command', async () => {
  const ctx = await createDiskFixture('stand-in');

  await ctx.driver.storage.createImpDisk(DISK_ID, { kind: 'empty' });

  const driver = createDiskDriver(ctx.driver.storage, async (args, options) => {
    await ctx.driver.growDisk(DISK_ID, 8192);

    return ctx.command(args, options);
  });

  await driver.growDisk(DISK_ID, 4096);

  await expect(driver.readDiskBytes(DISK_ID)).resolves.toBe(8192);
});

test('it waits for the aborted growth command to exit before a retry can grow the disk', async () => {
  const ctx = await createDiskFixture('stand-in');

  const controller = new AbortController();

  const reached = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  const events: string[] = [];

  await ctx.driver.storage.createImpDisk(DISK_ID, { kind: 'empty' });

  const driver = createDiskDriver(
    ctx.driver.storage,
    async (_args, options) => {
      invariant(options?.signal);

      reached.resolve(options.signal);

      await release.promise;

      events.push('exited');

      return { exitCode: 0, stdout: '', stderr: '' };
    },
    () => controller.signal,
  );

  const grow = async () => {
    try {
      await driver.growDisk(DISK_ID, 4096);
    } finally {
      events.push('returned');
    }
  };

  const growing = grow();

  const signal = await reached.promise;

  controller.abort(new Error('grow expired'));

  const size = await ctx.driver.readDiskBytes(DISK_ID);

  release.resolve();

  await expect(growing).rejects.toThrow('grow expired');

  expect(signal.aborted).toBeTrue();
  expect(size).toBe(0);
  expect(events).toStrictEqual(['exited', 'returned']);
});

test.each(['createDisk', 'captureDisk'] as const)(
  'it finishes cleaning up an aborted %s before the immediate retry writes',
  async (call) => {
    const ctx = await createDiskFixture('stand-in');

    const controller = new AbortController();

    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const events: string[] = [];

    const backend = createFixtureStorage(
      { ...ctx.resource, kind: 'xfs' },
      async (args, options) => {
        const target = args.at(-1);

        invariant(target !== undefined && target !== '' && options?.signal);
        writeFileSync(target, 'partial');

        reached.resolve();

        await release.promise;

        events.push('exited');

        return { exitCode: 0, stdout: '', stderr: '' };
      },
    );

    const driver = createDiskDriver(backend, ctx.command, () => controller.signal);

    await backend.writeArtifactTree(FILES_ID, (directory) => {
      writeFileSync(join(directory, 'disk.ext4'), 'source');

      return Promise.resolve();
    });

    const prepare = {
      createDisk: () => Promise.resolve(),
      captureDisk: async () => {
        await backend.createImpDisk(DISK_ID, { kind: 'empty' });

        writeFileSync(driver.resolveDisk(DISK_ID), 'source');
      },
    };

    await prepare[call]();

    const run = async () => {
      try {
        await DISK_CALLS[call](driver);
      } catch (error) {
        invariant(error === controller.signal.reason);

        events.push('retry');

        await DISK_CALLS[call](ctx.driver);
      }
    };

    const attempt = run();

    await reached.promise;

    controller.abort(new Error('clone expired'));

    await ctx.driver.readDiskBytes(DISK_ID);

    release.resolve();

    await attempt;

    const paths = {
      createDisk: driver.resolveDisk(DISK_ID),
      captureDisk: await backend.openPart(toStageKey(WORK_ID), 'disk'),
    };

    expect(events).toStrictEqual(['exited', 'retry']);
    expect(readFileSync(paths[call], 'utf8')).toBe('source');
  },
);

test.each(['snapshot', 'clone'] as const)(
  'it releases the ZFS snapshot after expiry at the end of %s',
  async (command) => {
    const ctx = await createDiskFixture('stub-zfs');

    const controller = new AbortController();

    const releases: string[] = [];

    const backend = createFixtureStorage(ctx.resource, async (argv, options) => {
      const result = await ctx.command(argv, options);

      if (argv[1] === command) {
        controller.abort(new Error('capture expired'));
      }

      if (argv[1] === 'destroy' && argv[2] === '-d' && result.exitCode === 0) {
        releases.push('released');
      }

      return result;
    });

    const driver = createDiskDriver(backend, ctx.command, () => controller.signal);

    await backend.createImpDisk(DISK_ID, { kind: 'empty' });

    writeFileSync(driver.resolveDisk(DISK_ID), 'original');

    await expect(driver.captureDisk(DISK_ID, WORK_ID)).rejects.toThrow('capture expired');

    expect(releases).toStrictEqual(['released']);

    await ctx.driver.captureDisk(DISK_ID, WORK_ID);

    const saved = await backend.openPart(toStageKey(WORK_ID), 'disk');

    expect(readFileSync(saved, 'utf8')).toBe('original');
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it restages a disk from another host after a kill on %s',
  async (kind) => {
    await diskContract.checkStage(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it keeps the old disk and proves the swap after a kill on %s',
  async (kind) => {
    await diskContract.checkSwap(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it repeats stage removal after a kill without losing the new disk on %s',
  async (kind) => {
    await diskContract.checkDrop(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it leaves the disk unchanged after losing a stage on %s',
  async (kind) => {
    await diskContract.checkLostStage(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it reports an unsettled swap when both disks are missing on %s',
  async (kind) => {
    await diskContract.checkMissingDisks(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it restores a migrated checkpoint by its storage key on %s',
  async (kind) => {
    await diskContract.checkMigratedDisk(kind);
  },
);

test.each(['first', 'second', 'both', 'reply'] as const)(
  'it checks which ZFS disk survived a failed rename (%s)',
  async (failure) => {
    await diskContract.checkRename('stub-zfs', failure);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it refuses a work ID outside the staging directory on %s',
  async (kind) => {
    const ctx = await createDiskFixture(kind);

    const work = toTagged<WorkID>('wrong/../other');

    await expect(ctx.driver.dropStage(work)).rejects.toThrow(/invalid disk stage name/u);
  },
);

test('it retires a ZFS stage with children and keeps a clone that depends on its snapshot', async () => {
  const ctx = await createDiskFixture('stub-zfs');

  const root = ctx.resource.root;
  const stage = `${root}/staging/op-${WORK_ID}`;
  const child = `${stage}/child`;
  const clone = `${root}/disks/other`;

  await runChecked(['zfs', 'create', stage], {}, ctx.command);
  await runChecked(['zfs', 'create', child], {}, ctx.command);
  await runChecked(['zfs', 'snapshot', `${child}@cp-kept`], {}, ctx.command);
  await runChecked(['zfs', 'clone', `${child}@cp-kept`, clone], {}, ctx.command);

  await ctx.driver.dropStage(WORK_ID);
  await ctx.driver.storage.stop();

  const zfs = createZfsCommands(ctx.command);

  await expect(zfs.listIfPresent(stage)).resolves.toStrictEqual([]);

  const entries = await zfs.list(clone);

  expect(entries[0]?.origin).toMatch(/\/retired\/[^/]+@cp-kept$/u);
});

test.each(['stand-in', 'stub-zfs'] as const)(
  'it keeps the displaced disk when another disk appears after a swap on %s',
  async (kind) => {
    await diskContract.checkConflict(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it clears a failed stage after a flush error on %s',
  async (kind) => {
    await diskContract.checkFailedStage(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it installs and recognizes a disk without a prior imp directory on %s',
  async (kind) => {
    await diskContract.checkInstall(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it refuses to install a stage with the wrong mark on %s',
  async (kind) => {
    await diskContract.checkWrongMark(kind);
  },
);

test.each(['stand-in', 'stub-zfs'] as const)(
  'it refuses to follow a link in place of a staged disk on %s',
  async (kind) => {
    await diskContract.checkLink(kind);
  },
);

test('it keeps a conflicting old file before a swap on XFS', async () => {
  await diskContract.checkSavedLink('stand-in');
});

test('it holds the staged inode through a lost file on XFS', async () => {
  await diskContract.checkInode('stand-in');
});

test('it repeats filename normalization on replay on ZFS', async () => {
  await diskContract.checkFilename('stub-zfs');
});

test('it removes a partial XFS clone before rejecting a failed stage', async () => {
  const ctx = await createDiskFixture('stand-in');

  await ctx.driver.storage.writeArtifactTree(FILES_ID, (directory) => {
    writeFileSync(join(directory, 'disk.ext4'), 'source');

    return Promise.resolve();
  });

  const storage = createFixtureStorage({ ...ctx.resource, kind: 'xfs' }, (args) => {
    const target = args.at(-1);

    invariant(target !== undefined && target !== '');
    writeFileSync(target, 'part');

    return Promise.resolve({ exitCode: 1, stdout: '', stderr: 'disk full' });
  });

  await expect(storage.stageDisk(WORK_ID, FILES_ID)).rejects.toThrow('disk full');

  expect(existsSync(join(ctx.resource.dataDir, 'staging', `op-${WORK_ID}`))).toBeFalse();
});
