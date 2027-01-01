import { expect, onTestFinished, test } from 'bun:test';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createStreamRunner, runCommand } from '@impz/process-bun';
import { ignoreRejection, toSettledResult, toTagged } from '@zgeoff/std';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import type { WorkID } from '../../../core/drivers/disk/types';
import type { FilesID, ImpID } from '../../../core/tables/types';
import type { CommandRunner } from '../../../platform/process/command-runner';
import { runChecked } from '../../../platform/process/run-checked';
import { writeToDiskAsync } from '../../../platform/process/write-to-disk-async';
import { diskContract } from '../../../test-utils/disk/disk-contract';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { writeSyncedFile } from '../../../test-utils/platform/write-synced-file';
import { buildMockSendBegin } from '../../../test-utils/vm/build-mock-send-begin';
import { StubZfsCrashError, buildStubZfs } from '../../../test-utils/vm/build-stub-zfs';
import { createTestArtifacts } from '../../../test-utils/vm/create-test-artifacts';
import { createZfsTestDataset } from '../../../test-utils/vm/create-zfs-test-dataset';
import { readArtifactHolders } from '../../../test-utils/vm/read-artifact-holders';
import { readArtifacts } from '../../../test-utils/vm/read-artifacts';
import { readZfsTestPool } from '../../../test-utils/vm/read-zfs-test-pool';
import { seedLegacyZfsCheckpoint } from '../../../test-utils/vm/seed-legacy-zfs-checkpoint';
import { seedLegacyZfsImage } from '../../../test-utils/vm/seed-legacy-zfs-image';
import { buildLegacySleepKey } from '../build-legacy-sleep-key';
import { buildSleepStageKey } from '../build-sleep-stage-key';
import { countTreeBytes } from '../count-tree-bytes';
import { writeDiskPart } from '../write-disk-part';
import { createZfsBackend } from './zfs-backend';

function setupTest(options: { readonly flush?: (paths: readonly string[]) => Promise<void> } = {}) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const root = mkdtempSync(join(tmpdir(), 'impd-zfs-test-'));

  stack.defer(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const dataDir = join(root, 'host');
  const peerDir = join(root, 'peer');
  const fake = buildStubZfs({ root: 'tank/imp', rootDir: dataDir });
  const peerFake = buildStubZfs({ root: 'tank/imp', rootDir: peerDir });
  const logs = captureImpdLogs();

  // what each flush to the disk found in place when it ran
  const flushes: { path: string; isPresent: boolean }[] = [];
  const copies: string[][] = [];

  const flushToDisk = async (paths: readonly string[]) => {
    for (const path of paths) {
      flushes.push({ path, isPresent: existsSync(path) });
    }

    const flush = options.flush ?? writeToDiskAsync;

    await flush(paths);
  };

  const work = toTagged<WorkID>(Bun.randomUUIDv7());
  const id = toTagged<ImpID>('a');
  const stage = `tank/imp/staging/op-${work}`;
  const old = `tank/imp/staging/old-${work}`;

  const restoreDisk = async (backend: ReturnType<typeof createZfsBackend>, key: string) => {
    const mark = await backend.stageDisk(work, toTagged<FilesID>(key));
    const result = await backend.swapDisk(id, work, mark);

    expect(result.kind).toBe('swapped');

    await backend.dropStage(work);
  };

  const startBackend = (run: CommandRunner = fake.run) => {
    const backend = createZfsBackend({
      dataDir,
      root: 'tank/imp',
      run: (argv, settings) => {
        if (argv[0] === 'cp') {
          copies.push(argv.slice(1, -2));
        }

        return run(argv, settings);
      },
      streams: fake.streams,
      readMounts: fake.readMounts,
      readModuleVersion: () => '2.4.4',
      writeToDisk: flushToDisk,
    });

    stack.defer(() => backend.waitForReclaim());

    return backend;
  };

  const prepareBackupProjection = async (backend: ReturnType<typeof startBackend>) => {
    const live = {
      impIds: new Set(['a']),
      checkpointIds: new Set<string>(),
      imageDigests: new Set(['sha256:9f2c']),
      artifactKeys: new Set(['bk-copy-a']),
      openOperationIds: new Set<string>(),
      templateKeys: new Set<string>(),
    };

    await backend.start(live);

    await seedLegacyZfsImage({ run: fake.run, dataDir, root: 'tank/imp' }, 'sha256:9f2c', () =>
      Promise.resolve(),
    );

    await backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

    writeFileSync(backend.resolveImpPaths('a').disk, 'captured disk');

    await backend.captureArtifactDisk('bk-copy-a', 'a');

    return {
      live,
      request: { imps: [{ impId: 'a', key: 'bk-copy-a', checkpoints: [] }], images: [] },
      mounted: join(dataDir, 'backup', 'tree', 'imps', 'a', 'disk'),
    };
  };

  const peerBackend = createZfsBackend({
    dataDir: peerDir,
    root: 'tank/imp',
    run: peerFake.run,
    streams: peerFake.streams,
    readMounts: peerFake.readMounts,
    readModuleVersion: () => '2.4.4',
  });

  stack.defer(() => peerBackend.waitForReclaim());

  const createPoolBackend = async () => {
    const pool = readZfsTestPool();

    invariant(pool);

    const dataset = await createZfsTestDataset(stack, pool);

    const startPoolBackend = (run: CommandRunner = runCommand) => {
      // The zfs_uiomove bug needs a VM killed during a disk read, and these tests run no VM.
      const backend = createZfsBackend({
        streams: createStreamRunner(),
        dataDir: dataset.dataDir,
        root: dataset.root,
        run,
        isUiomoveBugAllowed: true,
      });

      stack.defer(() => backend.waitForReclaim());

      return backend;
    };

    return {
      root: dataset.root,
      dataDir: dataset.dataDir,
      host: { run: runCommand, dataDir: dataset.dataDir, root: dataset.root },
      backend: startPoolBackend(),
      startBackend: startPoolBackend,
    };
  };

  return {
    stack,
    work,
    id,
    stage,
    old,
    restoreDisk,
    dataDir,
    fake,
    host: { run: fake.run, dataDir, root: 'tank/imp' },
    logs,
    flushes,
    copies,
    backend: startBackend(),
    startBackend,
    prepareBackupProjection,
    peer: {
      dataDir: peerDir,
      fake: peerFake,
      host: { run: peerFake.run, dataDir: peerDir, root: 'tank/imp' },
      backend: peerBackend,
    },
    createPoolBackend,
  };
}

test('#start refuses a userland and kernel module of different major versions', async () => {
  const ctx = setupTest();

  const backend = createZfsBackend({
    streams: createStreamRunner(),
    dataDir: ctx.dataDir,
    root: 'tank/imp',
    run: ctx.fake.run,
    readMounts: ctx.fake.readMounts,
    readModuleVersion: () => '3.0.0-1',
  });

  await expect(
    backend.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    }),
  ).rejects.toThrowWithMessage(
    Error,
    'zfs: the userland is 2.4.4 but the kernel module is 3.0.0-1; they must match in major version',
  );
});

test('#start warns about a minor version skew and goes on', async () => {
  const ctx = setupTest();

  const backend = createZfsBackend({
    streams: createStreamRunner(),
    dataDir: ctx.dataDir,
    root: 'tank/imp',
    run: ctx.fake.run,
    readMounts: ctx.fake.readMounts,
    readModuleVersion: () => '2.3.7',
  });

  ctx.stack.defer(() => backend.waitForReclaim());

  await backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(ctx.logs).toContain(
    'WARNING impd.zfs the userland is 2.4.4 but the kernel module is 2.3.7',
  );

  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'mem'))).toBe('tank/imp/mem');
});

test.each(['2.2.2-0ubuntu9.5', '2.3.4-1ubuntu2', '2.4.1'])(
  '#start refuses the kernel module %s, which has the zfs_uiomove short-copy bug',
  async (version) => {
    const ctx = setupTest();

    const backend = createZfsBackend({
      streams: createStreamRunner(),
      dataDir: ctx.dataDir,
      root: 'tank/imp',
      run: ctx.fake.run,
      readMounts: ctx.fake.readMounts,
      readModuleVersion: () => version,
    });

    const failed = await backend
      .start({
        impIds: new Set(),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      })
      .catch((error: unknown) => error);

    expect(failed).toBeInstanceOf(Error);

    expect(String(failed)).toBe(
      `Error: zfs: the zfs kernel module ${version} has the zfs_uiomove short-copy bug (openzfs/zfs#15918): a VM killed during a disk read can oops the kernel and hold its disk until a reboot; modules 2.3.7, 2.4.2 and later fix it; upgrade the module, or set IMP_ZFS_ALLOW_UIOMOVE_BUG=1 to start anyway`,
    );
  },
);

test.each(['2.2.2-0ubuntu9.5', '2.3.4-1ubuntu2', '2.4.1'])(
  '#start warns that the kernel module %s has the zfs_uiomove short-copy bug when the bug is allowed',
  async (version) => {
    const ctx = setupTest();

    const backend = createZfsBackend({
      streams: createStreamRunner(),
      dataDir: ctx.dataDir,
      root: 'tank/imp',
      run: ctx.fake.run,
      readMounts: ctx.fake.readMounts,
      readModuleVersion: () => version,
      isUiomoveBugAllowed: true,
    });

    ctx.stack.defer(() => backend.waitForReclaim());

    await backend.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    expect(backend.readWarnings()).toStrictEqual([
      `the zfs kernel module ${version} has the zfs_uiomove short-copy bug (openzfs/zfs#15918): a VM killed during a disk read can oops the kernel and hold its disk until a reboot; modules 2.3.7, 2.4.2 and later fix it`,
    ]);
  },
);

test.each(['2.3.7', '2.4.2', '2.4.4', '2.5.0-1'])(
  '#start gives no warning for the kernel module %s, which has the zfs_uiomove fix',
  async (version) => {
    const ctx = setupTest();

    const backend = createZfsBackend({
      streams: createStreamRunner(),
      dataDir: ctx.dataDir,
      root: 'tank/imp',
      run: ctx.fake.run,
      readMounts: ctx.fake.readMounts,
      readModuleVersion: () => version,
    });

    ctx.stack.defer(() => backend.waitForReclaim());

    await backend.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    expect(backend.readWarnings()).toStrictEqual([]);
    expect(ctx.logs).not.toContainEqual(expect.stringContaining('zfs_uiomove'));
  },
);

test('#start logs the zfs_uiomove warning and still mounts the storage when the bug is allowed', async () => {
  const ctx = setupTest();

  const backend = createZfsBackend({
    streams: createStreamRunner(),
    dataDir: ctx.dataDir,
    root: 'tank/imp',
    run: ctx.fake.run,
    readMounts: ctx.fake.readMounts,
    readModuleVersion: () => '2.3.4-1ubuntu2',
    isUiomoveBugAllowed: true,
  });

  ctx.stack.defer(() => backend.waitForReclaim());

  await backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(ctx.logs).toContain(
    'WARNING impd.zfs the zfs kernel module 2.3.4-1ubuntu2 has the zfs_uiomove short-copy bug (openzfs/zfs#15918): a VM killed during a disk read can oops the kernel and hold its disk until a reboot; modules 2.3.7, 2.4.2 and later fix it',
  );

  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'mem'))).toBe('tank/imp/mem');
});

test('#start mounts nothing on a kernel module with the zfs_uiomove bug', async () => {
  const ctx = setupTest();

  const backend = createZfsBackend({
    streams: createStreamRunner(),
    dataDir: ctx.dataDir,
    root: 'tank/imp',
    run: ctx.fake.run,
    readMounts: ctx.fake.readMounts,
    readModuleVersion: () => '2.3.4-1ubuntu2',
  });

  const failed = await backend
    .start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    })
    .catch((error: unknown) => error);

  expect(failed).toBeInstanceOf(Error);
  expect(String(failed)).toInclude('IMP_ZFS_ALLOW_UIOMOVE_BUG=1');
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'mem'))).toBeNull();
});

test('#start refuses a host whose zfs kernel module is not loaded', async () => {
  const ctx = setupTest();

  const backend = createZfsBackend({
    streams: createStreamRunner(),
    dataDir: ctx.dataDir,
    root: 'tank/imp',
    run: ctx.fake.run,
    readMounts: ctx.fake.readMounts,
    readModuleVersion: () => null,
  });

  await expect(
    backend.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    }),
  ).rejects.toThrowWithMessage(
    Error,
    'zfs: the kernel module is not loaded (no /sys/module/zfs/version)',
  );
});

test('#start refuses a data dir that is not the root dataset', async () => {
  const ctx = setupTest();

  const backend = createZfsBackend({
    streams: createStreamRunner(),
    dataDir: ctx.dataDir,
    root: 'tank/other',
    run: ctx.fake.run,
    readMounts: ctx.fake.readMounts,
    readModuleVersion: () => '2.4.4',
  });

  await expect(
    backend.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    }),
  ).rejects.toThrowWithMessage(
    Error,
    `zfs: tank/other is not mounted on ${ctx.dataDir} (host/scripts/setup-storage.sh mounts it)`,
  );
});

test('#start refuses a memory dir that holds another dataset', async () => {
  const ctx = setupTest();

  await ctx.fake.run(['zfs', 'create', 'tank/imp/other']);

  mkdirSync(join(ctx.dataDir, 'mem'), { recursive: true });

  await ctx.fake.run(['mount', '-t', 'zfs', 'tank/imp/other', join(ctx.dataDir, 'mem')]);

  await expect(
    ctx.backend.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    }),
  ).rejects.toThrowWithMessage(
    Error,
    `zfs: ${join(ctx.dataDir, 'mem')} has tank/imp/other mounted, not tank/imp/mem`,
  );
});

test('#start makes the datasets it needs and mounts the memory dataset', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(ctx.fake.commands.filter((command) => command.startsWith('zfs create'))).toStrictEqual([
    'zfs create tank/imp/mem',
    'zfs create -o recordsize=16K tank/imp/disks',
    'zfs create -o recordsize=16K tank/imp/images',
    'zfs create -o recordsize=16K tank/imp/artifacts',
    'zfs create -o recordsize=16K tank/imp/staging',
    'zfs create tank/imp/retired',
    'zfs create -o refreservation=1G tank/imp/reserve',
  ]);

  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'mem'))).toBe('tank/imp/mem');
});

test('#start after a container restart makes no dataset again and remounts the memory dataset', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  ctx.fake.restart(true);

  const before = ctx.fake.commands.length;
  const restarted = ctx.startBackend();

  await restarted.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(
    ctx.fake.commands.slice(before).filter((command) => command.startsWith('zfs create')),
  ).toStrictEqual([]);

  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'mem'))).toBe('tank/imp/mem');
});

test('#writeArtifactTree stores the files in a dataset under the artifacts dataset', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.writeArtifactTree('new-op1', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'rootfs');

    return Promise.resolve();
  });

  expect({
    mounted: ctx.fake.readMountedAt(join(ctx.dataDir, 'artifacts', 'new-op1')),
    file: readFileSync(join(ctx.dataDir, 'artifacts', 'new-op1', 'rootfs.ext4'), 'utf8'),
  }).toStrictEqual({ mounted: 'tank/imp/artifacts/new-op1', file: 'rootfs' });
});

test('#captureArtifactDisk clones the imp disk into a dataset mounted at the key', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.createImpDisk('a', { kind: 'empty' });
  await ctx.backend.captureArtifactDisk('new-op1', 'a');

  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'artifacts', 'new-op1'))).toBe(
    'tank/imp/artifacts/new-op1',
  );
});

test('#captureArtifactDisk does not wait for a removal that holds the general lock', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.createImpDisk('a', { kind: 'empty' });
  await ctx.backend.writeArtifactTree('img-one', () => Promise.resolve());

  const blocked = ctx.fake.blockBefore((command) =>
    command.startsWith('zfs rename tank/imp/artifacts/img-one '),
  );

  const removing = ctx.backend.removeArtifact('img-one');

  await blocked.reached;

  const captured = ctx.backend.captureArtifactDisk('new-op1', 'a');

  await expect(captured).resolves.toBeGreaterThanOrEqual(0);

  blocked.release();

  await removing;
});

test('#renameArtifact renames the dataset and mounts it at the new key', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.writeArtifactTree('new-op1', () => Promise.resolve());
  await ctx.backend.renameArtifact('new-op1', 'img-one');

  expect({
    datasets: ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/artifacts/')),
    mounted: ctx.fake.readMountedAt(join(ctx.dataDir, 'artifacts', 'img-one')),
  }).toStrictEqual({
    datasets: ['tank/imp/artifacts/img-one'],
    mounted: 'tank/imp/artifacts/img-one',
  });
});

test('#renameArtifact finds the dataset renamed when it runs again', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.writeArtifactTree('new-op1', () => Promise.resolve());
  await ctx.backend.renameArtifact('new-op1', 'img-one');

  await expect(ctx.backend.renameArtifact('new-op1', 'img-one')).resolves.toBeUndefined();
});

test('#renameArtifact refuses a staged artifact that does not exist', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await expect(ctx.backend.renameArtifact('new-none', 'img-one')).rejects.toThrow(
    /no artifact new-none/u,
  );
});

test('#removeArtifact destroys the dataset and unmounts it', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.writeArtifactTree('img-one', () => Promise.resolve());
  await ctx.backend.removeArtifact('img-one');

  expect({
    datasets: ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/artifacts/')),
    isStored: existsSync(join(ctx.dataDir, 'artifacts', 'img-one')),
  }).toStrictEqual({ datasets: [], isStored: false });
});

test('#readArtifactKeys lists the datasets of the artifacts that start with the prefix', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.writeArtifactTree('fetch-aa-img-one', () => Promise.resolve());
  await ctx.backend.writeArtifactTree('fetch-bb-img-two', () => Promise.resolve());
  await ctx.backend.writeArtifactTree('img-three', () => Promise.resolve());

  await expect(ctx.backend.readArtifactKeys('fetch-aa-')).resolves.toStrictEqual([
    'fetch-aa-img-one',
  ]);
});

test('#removeArtifact does nothing for an artifact that is already gone', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await expect(ctx.backend.removeArtifact('img-one')).resolves.toBeUndefined();
});

test('#removeArtifact leaves an image and the other artifacts alone', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.writeArtifactTree('img-one', () => Promise.resolve());
  await ctx.backend.writeArtifactTree('img-two', () => Promise.resolve());
  await ctx.backend.removeArtifact('img-one');

  expect(
    ctx.fake.listDatasets().filter((name) => /\/(?:images|artifacts)\//u.test(name)),
  ).toStrictEqual(['tank/imp/artifacts/img-two', 'tank/imp/images/9f2c']);
});

test('#removeArtifact rejects while the retiring rename fails, and the dataset stays', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.writeArtifactTree('img-one', () => Promise.resolve());

  ctx.fake.failOnce((command) => command.startsWith('zfs rename tank/imp/artifacts/img-one '));

  const removed = ctx.backend.removeArtifact('img-one');

  await expect(removed).rejects.toThrow(/rename.*failed/u);

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/artifacts/')),
  ).toStrictEqual(['tank/imp/artifacts/img-one']);
});

test('#removeArtifact retires the dataset on a retry after a failed rename', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.writeArtifactTree('img-one', () => Promise.resolve());

  ctx.fake.failOnce((command) => command.startsWith('zfs rename tank/imp/artifacts/img-one '));

  await ctx.backend.removeArtifact('img-one').catch(() => null);
  await ctx.backend.removeArtifact('img-one');

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/artifacts/')),
  ).toStrictEqual([]);
});

test('#writeArtifactTree refuses a key outside the artifacts dataset', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await expect(ctx.backend.writeArtifactTree('../x', () => Promise.resolve())).rejects.toThrow(
    /is not a storage key/u,
  );
});

test('#captureArtifactDisk refuses a key outside the artifacts dataset', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await expect(ctx.backend.captureArtifactDisk('../x', 'a')).rejects.toThrow(
    /is not a storage key/u,
  );
});

test('#renameArtifact refuses a key outside the artifacts dataset', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await expect(ctx.backend.renameArtifact('new-op1', '../x')).rejects.toThrow(
    /is not a storage key/u,
  );
});

test('#removeArtifact refuses a key outside the artifacts dataset', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await expect(ctx.backend.removeArtifact('../x')).rejects.toThrow(/is not a storage key/u);
});

test('it keeps the hold on the parent while the removal of the child fails and the child stays removing', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const artifacts = await createTestArtifacts({ buildStorage: () => ctx.backend });

  await artifacts.seed.impDisk('imp-a', 'disk of a');

  const parentResult = await artifacts.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    source: { kind: 'imp-disk', impId: 'imp-a' },
    holder: 'pin:owner',
  });

  const parent = artifacts.requireCreated(parentResult);

  const childResult = await artifacts.artifacts.createArtifact({
    kind: 'sleep',
    origin: { impId: 'imp-a' },
    parentId: parent.id,
    source: { kind: 'imp-disk', impId: 'imp-a' },
  });

  const child = artifacts.requireCreated(childResult);

  await artifacts.artifacts.releaseArtifact(parent.id, { holder: 'pin:owner' });

  ctx.fake.failOnce((command) => command.startsWith(`zfs rename tank/imp/artifacts/${child.id} `));

  await artifacts.retention.reconcile(artifacts.reconcilerContext).catch(() => null);

  const rows = await readArtifacts(artifacts.db);
  const parentHolders = await readArtifactHolders(artifacts.db, parent.id);

  expect({
    states: rows.map((artifact) => [artifact.id, artifact.state]),
    parentHolders,
  }).toStrictEqual({
    states: [
      [parent.id, 'ready'],
      [child.id, 'removing'],
    ],
    parentHolders: [`artifact:${child.id}`],
  });
});

test.skipIf(readZfsTestPool() === null)(
  'it removes the files of an artifact from a real pool',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await pool.backend.writeArtifactTree('new-op1', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'rootfs');

      return Promise.resolve();
    });

    await pool.backend.renameArtifact('new-op1', 'img-one');

    const dataset = `${pool.root}/artifacts/img-one`;

    const before = await runCommand(['zfs', 'list', '-H', '-o', 'name', '-r', pool.root]);

    await pool.backend.removeArtifact('img-one');

    const after = await runCommand(['zfs', 'list', '-H', '-o', 'name', '-r', pool.root]);

    expect({
      listedBefore: before.stdout.includes(dataset),
      listedAfter: after.stdout.includes(dataset),
    }).toStrictEqual({ listedBefore: true, listedAfter: false });
  },
);

test('#openPart returns the disk file at the dataset mount point', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.writeArtifactTree('img-one', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'rootfs');

    return Promise.resolve();
  });

  const path = await ctx.backend.openPart('img-one', 'disk');

  expect({ path, content: readFileSync(path, 'utf8') }).toStrictEqual({
    path: join(ctx.dataDir, 'artifacts', 'img-one', 'rootfs.ext4'),
    content: 'rootfs',
  });
});

test('#readPartState says present for a disk file at the dataset mount point', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.writeArtifactTree('img-one', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'rootfs');

    return Promise.resolve();
  });

  const outcome = await ctx.backend.readPartState('img-one', 'disk');

  expect(outcome).toBe('present');
});

test('#readPartState says missing for an artifact with no disk file', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.writeArtifactTree('img-one', (directory) => {
    writeFileSync(join(directory, 'config.json'), '{}');

    return Promise.resolve();
  });

  const outcome = await ctx.backend.readPartState('img-one', 'disk');

  expect(outcome).toBe('missing');
});

test('#readPartState says unreadable for a disk file that a stat fails on with another error', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.writeArtifactTree('img-one', (directory) => {
    symlinkSync('rootfs.ext4', join(directory, 'rootfs.ext4'));

    return Promise.resolve();
  });

  const outcome = await ctx.backend.readPartState('img-one', 'disk');

  expect(outcome).toBe('unreadable');
});

test('#readPartState finds the disk of a migrated image in the old layout', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'rootfs');

    return Promise.resolve();
  });

  const outcome = await ctx.backend.readPartState('sha256:9f2c', 'disk');

  expect(outcome).toBe('present');
});

test('#readPartState says missing for a migrated image whose rootfs file is gone', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  const outcome = await ctx.backend.readPartState('sha256:9f2c', 'disk');

  expect(outcome).toBe('missing');
});

test('#readPartState says missing for a migrated image whose dataset is gone', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const outcome = await ctx.backend.readPartState('sha256:9f2c', 'disk');

  expect(outcome).toBe('missing');
});

test('#readPartState says present for a migrated checkpoint whose snapshot is listed', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-old');

  const outcome = await ctx.backend.readPartState('a/cp-old', 'disk');

  expect(outcome).toBe('present');
});

test('#readPartState says missing for a migrated checkpoint whose snapshot is gone', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-old');

  await ctx.backend.removeArtifact('a/cp-old');
  await ctx.backend.waitForReclaim();

  const outcome = await ctx.backend.readPartState('a/cp-old', 'disk');

  expect(outcome).toBe('missing');
});

test('#readPartState says missing for a key the backend cannot place', async () => {
  const ctx = setupTest();

  const outcome = await ctx.backend.readPartState('../x', 'disk');

  expect(outcome).toBe('missing');
});

test.skipIf(readZfsTestPool() === null)(
  'it reads the disk of an artifact at the mount point of its dataset on a real pool',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await pool.backend.createImpDisk('a', { kind: 'empty' });

    writeFileSync(pool.backend.resolveImpPaths('a').disk, 'disk of a');

    await pool.backend.captureArtifactDisk('new-op1', 'a');
    await pool.backend.renameArtifact('new-op1', 'img-one');

    const path = await pool.backend.openPart('img-one', 'disk');

    expect({ path, content: readFileSync(path, 'utf8') }).toStrictEqual({
      path: join(pool.dataDir, 'artifacts', 'img-one', 'rootfs.ext4'),
      content: 'disk of a',
    });
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it captures and seals the disk of a stopped imp as a move-disk on a real pool',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    const artifacts = await createTestArtifacts({ buildStorage: () => pool.backend });

    await artifacts.seed.impDisk('imp-a', 'disk of a stopped imp');

    const created = await artifacts.artifacts.createArtifact({
      kind: 'move-disk',
      origin: { impId: 'imp-a' },
      source: { kind: 'imp-disk', impId: 'imp-a' },
      holder: 'set:move/t1',
    });

    const disk = artifacts.requireCreated(created);

    await artifacts.sealer.reconciler.reconcile(artifacts.reconcilerContext);

    const [sealed] = await readArtifacts(artifacts.db);
    const path = await pool.backend.openPart(disk.id, 'disk');

    expect({
      kind: sealed?.kind,
      parts: sealed?.parts,
      hasDigest: sealed?.digest?.startsWith('sha256:'),
      content: readFileSync(path, 'utf8'),
    }).toStrictEqual({
      kind: 'move-disk',
      parts: ['disk'],
      hasDigest: true,
      content: 'disk of a stopped imp',
    });
  },
);

test('#createImpDisk makes an imp disk a mounted clone of the image', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  expect(ctx.fake.readOrigin('tank/imp/disks/a')).toBe('tank/imp/images/9f2c@base');
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'a', 'disk'))).toBe('tank/imp/disks/a');
});

test('#createImpDisk names the disk of a fetched artifact as an imp disk on zfs', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.writeArtifactTree('md-moved', (directory) => {
    writeFileSync(join(directory, 'disk.ext4'), 'moved disk');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('c', { kind: 'artifact', key: 'md-moved' });

  expect(readdirSync(join(ctx.dataDir, 'imps', 'c', 'disk'))).toStrictEqual(['rootfs.ext4']);
  expect(readFileSync(ctx.backend.resolveImpPaths('c').disk, 'utf8')).toBe('moved disk');
});

test('#resolveImpPaths puts the disk in its dataset and the memory in the memory dataset', () => {
  const ctx = setupTest();
  const paths = ctx.backend.resolveImpPaths('a');

  expect(paths.disk).toBe(join(ctx.dataDir, 'imps', 'a', 'disk', 'rootfs.ext4'));
  expect(paths.memFile).toBe(join(ctx.dataDir, 'mem', 'a', 'mem'));
  expect(paths.vmIdentity).toBe(join(ctx.dataDir, 'imps', 'a', 'vm.json'));
});

test('#createImpDisk makes an empty disk a dataset of its own holding a zero-length file', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.createImpDisk('b', { kind: 'empty' });

  expect(ctx.fake.readOrigin('tank/imp/disks/b')).toBeNull();
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'b', 'disk'))).toBe('tank/imp/disks/b');
  expect(readdirSync(join(ctx.dataDir, 'imps', 'b', 'disk'))).toStrictEqual(['rootfs.ext4']);
});

test('#createImpDisk refuses a checkpoint that no snapshot holds', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await expect(
    ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'a/cp-gone' }),
  ).rejects.toThrowWithMessage(Error, 'zfs: expected one snapshot named cp-gone, found 0');
});

test('#stageDisk stages a clone before the halt and keeps every other checkpoint', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-old');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-new');

  const mark = await ctx.backend.stageDisk(ctx.work, toTagged<FilesID>('a/cp-old'));

  expect(ctx.fake.listDatasets()).toContain(ctx.stage);
  expect(ctx.fake.readOrigin('tank/imp/disks/a')).toBe('tank/imp/images/9f2c@base');

  const swap = await ctx.backend.swapDisk(ctx.id, ctx.work, mark);

  expect(swap.kind).toBe('swapped');

  await ctx.backend.dropStage(ctx.work);

  const retired = ctx.fake.listDatasets().find((name) => name.startsWith('tank/imp/retired/'));

  invariant(retired !== undefined);

  expect(ctx.fake.readOrigin('tank/imp/disks/a')).toBe(`${retired}@cp-old`);
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'a', 'disk'))).toBe('tank/imp/disks/a');

  expect(ctx.fake.listSnapshots()).toStrictEqual([
    'tank/imp/images/9f2c@base',
    `${retired}@cp-new`,
    `${retired}@cp-old`,
  ]);
});

test('#swapDisk lists only the datasets it needs, and so does the reclaim after it', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.backend.createImpDisk('a', { kind: 'empty' });
  await ctx.backend.captureArtifactDisk('cp-one', 'a');
  await ctx.restoreDisk(ctx.backend, 'cp-one');
  await ctx.backend.waitForReclaim();

  const before = ctx.fake.commands.length;

  await ctx.restoreDisk(ctx.backend, 'cp-one');
  await ctx.backend.waitForReclaim();

  const listed = ctx.fake.commands
    .slice(before)
    .filter((command) => command.startsWith('zfs list'))
    .map((command) => command.split(' ').at(-1));

  expect({
    listed,
    retired: ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  }).toStrictEqual({
    listed: [
      'tank/imp/artifacts/cp-one',
      ctx.stage,
      ctx.stage,
      ctx.old,
      'tank/imp/retired',
      'tank/imp/retired',
    ],
    retired: [],
  });
});

test('#swapDisk restores a newer checkpoint that an earlier restore retired', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-old');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-new');

  await ctx.restoreDisk(ctx.backend, 'a/cp-old');

  const retired = ctx.fake.listDatasets().find((name) => name.startsWith('tank/imp/retired/'));

  invariant(retired !== undefined);

  await ctx.restoreDisk(ctx.backend, 'a/cp-new');
  await ctx.backend.waitForReclaim();

  expect(ctx.fake.readOrigin('tank/imp/disks/a')).toBe(`${retired}@cp-new`);
});

test('#swapDisk drops the staged clone and keeps the disk when the halt fails', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-one');

  await ctx.backend.stageDisk(ctx.work, toTagged<FilesID>('a/cp-one'));
  await ctx.backend.dropStage(ctx.work);

  expect(ctx.fake.listDatasets()).not.toContain(ctx.stage);
  expect(ctx.fake.readOrigin('tank/imp/disks/a')).toBe('tank/imp/images/9f2c@base');
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'a', 'disk'))).toBe('tank/imp/disks/a');
});

test('#dropStage can retry when retiring the staged clone fails', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-one');

  await ctx.backend.stageDisk(ctx.work, toTagged<FilesID>('a/cp-one'));

  ctx.fake.failOnce((command) => command.startsWith(`zfs rename ${ctx.stage} `));

  await expect(ctx.backend.dropStage(ctx.work)).rejects.toThrow(/zfs rename/u);

  expect(ctx.fake.listDatasets()).toContain(ctx.stage);

  await ctx.backend.dropStage(ctx.work);

  expect(ctx.fake.listDatasets()).not.toContain(ctx.stage);
});

test('#start drops the clone a restore whose halt failed could not drop', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-one');

  await ctx.backend.stageDisk(ctx.work, toTagged<FilesID>('a/cp-one'));

  ctx.fake.failOnce((command) => command.startsWith(`zfs rename ${ctx.stage} `));

  await expect(ctx.backend.dropStage(ctx.work)).rejects.toThrow(/zfs rename/u);

  ctx.fake.restart(true);

  const restarted = ctx.startBackend();

  await restarted.start({
    impIds: new Set(['a']),
    checkpointIds: new Set(['cp-one']),
    imageDigests: new Set(['sha256:9f2c']),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(ctx.fake.listDatasets()).not.toContain(ctx.stage);
});

test('#swapDisk remounts the old disk when the swap fails to retire it', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-one');

  const mark = await ctx.backend.stageDisk(ctx.work, toTagged<FilesID>('a/cp-one'));

  ctx.fake.failOnce((command) => command.startsWith('zfs rename tank/imp/disks/a '));

  const result = await ctx.backend.swapDisk(ctx.id, ctx.work, mark);

  expect(result.kind).toBe('unchanged');

  await ctx.backend.dropStage(ctx.work);

  expect(ctx.fake.readOrigin('tank/imp/disks/a')).toBe('tank/imp/images/9f2c@base');
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'a', 'disk'))).toBe('tank/imp/disks/a');
  expect(ctx.fake.listDatasets()).not.toContain(ctx.stage);
});

test('#swapDisk undoes the swap when its last rename fails', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-one');

  const mark = await ctx.backend.stageDisk(ctx.work, toTagged<FilesID>('a/cp-one'));

  ctx.fake.failOnce((command) => command.startsWith(`zfs rename ${ctx.stage} `));

  const result = await ctx.backend.swapDisk(ctx.id, ctx.work, mark);

  expect(result.kind).toBe('unchanged');
  expect(ctx.fake.readOrigin('tank/imp/disks/a')).toBe('tank/imp/images/9f2c@base');
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'a', 'disk'))).toBe('tank/imp/disks/a');
});

test('#swapDisk reports unsettled when repair fails too', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-one');

  const mark = await ctx.backend.stageDisk(ctx.work, toTagged<FilesID>('a/cp-one'));

  ctx.fake.failOnce((command) => command.startsWith(`zfs rename ${ctx.stage} `));
  ctx.fake.failOnce((command) => command.startsWith(`zfs rename ${ctx.old} `));

  const result = await ctx.backend.swapDisk(ctx.id, ctx.work, mark);

  expect(result.kind).toBe('unsettled');

  const retry = await ctx.backend.swapDisk(ctx.id, ctx.work, mark);

  expect(retry.kind).toBe('swapped');
});

test.each([
  [
    'umount',
    /^umount /u,
    false,
    ['INFO impd.zfs destroyed tank/imp/staging/restore-a, a clone or build a crash cut short'],
  ],
  [
    'retire',
    /^zfs rename tank\/imp\/disks\/a /u,
    false,
    ['INFO impd.zfs destroyed tank/imp/staging/restore-a, a clone or build a crash cut short'],
  ],
  [
    'rename',
    /^zfs rename tank\/imp\/staging\/restore-a /u,
    true,
    ['INFO impd.zfs finished the restore of a that a crash cut short'],
  ],
  ['mount', /^mount -t zfs tank\/imp\/disks\/a /u, true, []],
])(
  '#start settles a restore that a crash cut short before its %s (restored: %p)',
  async (_step, before, isRestored, expectedLines) => {
    const ctx = setupTest();

    await ctx.backend.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

    await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

    await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-one');

    const directory = join(ctx.dataDir, 'imps', 'a', 'disk');
    const legacy = 'tank/imp/staging/restore-a';

    await runChecked(['zfs', 'clone', 'tank/imp/disks/a@cp-one', legacy], {}, ctx.fake.run);

    ctx.fake.crashBefore((command) => before.test(command));

    const complete = async () => {
      await runChecked(['umount', directory], {}, ctx.fake.run);

      await runChecked(
        ['zfs', 'rename', 'tank/imp/disks/a', 'tank/imp/retired/legacy'],
        {},
        ctx.fake.run,
      );

      await runChecked(['zfs', 'rename', legacy, 'tank/imp/disks/a'], {}, ctx.fake.run);
      await runChecked(['mount', '-t', 'zfs', 'tank/imp/disks/a', directory], {}, ctx.fake.run);
    };

    await expect(complete()).rejects.toThrow(StubZfsCrashError);

    ctx.fake.restart(true);

    const restarted = ctx.startBackend();
    const lines = captureImpdLogs();

    await restarted.start({
      impIds: new Set(['a']),
      checkpointIds: new Set(['cp-one']),
      imageDigests: new Set(['sha256:9f2c']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    expect(lines).toStrictEqual(expectedLines);
    expect(ctx.fake.listDatasets().filter((name) => name.includes('/staging/'))).toStrictEqual([]);
    expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'a', 'disk'))).toBe('tank/imp/disks/a');
    expect(ctx.fake.readOrigin('tank/imp/disks/a')?.endsWith('@cp-one')).toBe(isRestored);
    expect(ctx.fake.listSnapshots().filter((name) => name.endsWith('@cp-one'))).toHaveLength(1);
  },
);

test('#start leaves the disk as it was after a crash before the restore clone', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-one');

  ctx.fake.crashBefore((command) => command.startsWith('zfs clone'));

  await expect(ctx.backend.stageDisk(ctx.work, toTagged<FilesID>('a/cp-one'))).rejects.toThrow(
    StubZfsCrashError,
  );

  ctx.fake.restart(true);

  const restarted = ctx.startBackend();

  await restarted.start({
    impIds: new Set(['a']),
    checkpointIds: new Set(['cp-one']),
    imageDigests: new Set(['sha256:9f2c']),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(ctx.fake.readOrigin('tank/imp/disks/a')).toBe('tank/imp/images/9f2c@base');
});

test('#start drops the staged clone and keeps the disk after impd died during the halt', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-one');

  await runChecked(
    ['zfs', 'clone', 'tank/imp/disks/a@cp-one', 'tank/imp/staging/restore-a'],
    {},
    ctx.fake.run,
  );

  ctx.fake.restart(true);

  const restarted = ctx.startBackend();

  await restarted.start({
    impIds: new Set(['a']),
    checkpointIds: new Set(['cp-one']),
    imageDigests: new Set(['sha256:9f2c']),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(ctx.fake.readOrigin('tank/imp/disks/a')).toBe('tank/imp/images/9f2c@base');
  expect(ctx.fake.listDatasets()).not.toContain('tank/imp/staging/restore-a');
});

test('#removeArtifact of a legacy checkpoint frees the disk a restore retired once its last checkpoint goes', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-old');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-new');

  await ctx.restoreDisk(ctx.backend, 'a/cp-old');
  await ctx.backend.waitForReclaim();
  await ctx.backend.removeArtifact('a/cp-new');
  await ctx.backend.waitForReclaim();

  const retiredBefore = ctx.fake
    .listDatasets()
    .filter((name) => name.startsWith('tank/imp/retired/'));

  await ctx.backend.removeArtifact('a/cp-old');
  await ctx.backend.waitForReclaim();

  expect(retiredBefore).toHaveLength(1);

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  ).toStrictEqual([]);

  expect(ctx.fake.listSnapshots()).toStrictEqual(['tank/imp/images/9f2c@base']);
  expect(ctx.fake.readOrigin('tank/imp/disks/a')).toBe('tank/imp/images/9f2c@base');
});

test('#removeArtifact of a legacy checkpoint refuses a checkpoint id that two snapshots carry', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.fake.run(['zfs', 'snapshot', 'tank/imp/disks/a@cp-twice']);
  await ctx.fake.run(['zfs', 'snapshot', 'tank/imp/disks/b@cp-twice']);

  await expect(ctx.backend.removeArtifact('a/cp-twice')).rejects.toThrowWithMessage(
    Error,
    'zfs: 2 snapshots are named cp-twice',
  );
});

test('#createImpDisk forks a live disk from a fork snapshot marked for deferred destroy', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.createImpDisk('b', { kind: 'imp', impId: 'a' });

  const forkSnapshot = ctx.fake.readOrigin('tank/imp/disks/b');

  invariant(forkSnapshot !== null);

  expect(forkSnapshot).toMatch(/^tank\/imp\/disks\/a@fork-/u);
  expect(ctx.fake.isDeferred(forkSnapshot)).toBeTrue();
});

test('#removeImpDisk retires a fork source and its checkpoint while the fork lives on', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-one');

  await ctx.backend.createImpDisk('b', { kind: 'imp', impId: 'a' });
  await ctx.backend.removeImpDisk('a', [{ id: 'cp-one', key: 'a/cp-one', isPinned: false }]);
  await ctx.backend.waitForReclaim();

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  ).toStrictEqual([]);

  expect(ctx.fake.listDatasets()).toContain('tank/imp/disks/b');
  expect(ctx.fake.readOrigin('tank/imp/disks/b')).toBe('tank/imp/images/9f2c@base');
  expect(ctx.fake.listSnapshots()).toStrictEqual(['tank/imp/images/9f2c@base']);
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'a', 'disk'))).toBeNull();
});

test('#removeImpDisk frees every snapshot once the fork goes after its source', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-one');

  await ctx.backend.createImpDisk('b', { kind: 'imp', impId: 'a' });
  await ctx.backend.removeImpDisk('a', [{ id: 'cp-one', key: 'a/cp-one', isPinned: false }]);
  await ctx.backend.waitForReclaim();
  await ctx.backend.removeImpDisk('b', []);
  await ctx.backend.waitForReclaim();
  await ctx.backend.waitForReclaim();

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/disks/')),
  ).toStrictEqual([]);

  expect(ctx.fake.listSnapshots()).toStrictEqual(['tank/imp/images/9f2c@base']);
});

test('#removeArtifact of a legacy checkpoint keeps a checkpoint a fork holds until the fork is destroyed', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-one');

  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'a/cp-one' });

  const forkOrigin = ctx.fake.readOrigin('tank/imp/disks/b');

  await ctx.backend.removeArtifact('a/cp-one');
  await ctx.backend.waitForReclaim();
  await ctx.backend.waitForReclaim();

  const isDeferredWhileForked = ctx.fake.isDeferred('tank/imp/disks/a@cp-one');

  await ctx.backend.removeImpDisk('b', []);
  await ctx.backend.waitForReclaim();
  await ctx.backend.waitForReclaim();

  expect(forkOrigin).toBe('tank/imp/disks/a@cp-one');
  expect(isDeferredWhileForked).toBeTrue();
  expect(ctx.fake.listSnapshots()).toStrictEqual(['tank/imp/images/9f2c@base']);
});

test('#removeArtifact of a legacy image hands its blocks to the first imp cloned from it', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.removeArtifact('sha256:9f2c');
  await ctx.backend.waitForReclaim();

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  ).toStrictEqual([]);

  expect(ctx.fake.listDatasets()).not.toContain('tank/imp/images/9f2c');
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'images', '9f2c'))).toBeNull();
  expect(ctx.fake.readOrigin('tank/imp/disks/a')).toBeNull();

  const base = ctx.fake.readOrigin('tank/imp/disks/b');

  invariant(base !== null);

  expect(base).toMatch(/^tank\/imp\/disks\/a@base-.+$/v);
  expect(ctx.fake.isDeferred(base)).toBeTrue();
});

test('#removeImpDisk frees a removed image once its clones go, the promoted one first', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.removeArtifact('sha256:9f2c');
  await ctx.backend.waitForReclaim();
  await ctx.backend.removeImpDisk('a', []);
  await ctx.backend.waitForReclaim();
  await ctx.backend.removeImpDisk('b', []);
  await ctx.backend.waitForReclaim();

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/disks/')),
  ).toStrictEqual([]);

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  ).toStrictEqual([]);

  expect(ctx.fake.listSnapshots()).toStrictEqual([]);
});

test('#removeArtifact of a legacy image reclaims a template, its source and the imps cloned from it', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-one');

  await ctx.backend.captureArtifactDisk('tpl-1', 'a');
  await ctx.backend.createImpDisk('c', { kind: 'artifact', key: 'tpl-1' });
  await ctx.backend.createImpDisk('d', { kind: 'artifact', key: 'tpl-1' });

  const cloneOrigin = ctx.fake.readOrigin('tank/imp/disks/c');

  await ctx.backend.removeImpDisk('a', [{ id: 'cp-one', key: 'a/cp-one', isPinned: false }]);
  await ctx.backend.waitForReclaim();
  await ctx.backend.removeArtifact('tpl-1');
  await ctx.backend.waitForReclaim();
  await ctx.backend.removeImpDisk('c', []);
  await ctx.backend.waitForReclaim();
  await ctx.backend.removeImpDisk('d', []);
  await ctx.backend.waitForReclaim();

  expect(cloneOrigin).toBe('tank/imp/artifacts/tpl-1@base');

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  ).toStrictEqual([]);

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/disks/')),
  ).toStrictEqual([]);

  expect(ctx.fake.listDatasets()).not.toContain('tank/imp/artifacts/tpl-1');
  expect(ctx.fake.listSnapshots()).toStrictEqual(['tank/imp/images/9f2c@base']);
});

test('#removeArtifact of an image leaves the disks of two templates that no imp has used yet', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:9f2c' });

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'disk of a');
  writeFileSync(ctx.backend.resolveImpPaths('b').disk, 'disk of b');

  await ctx.backend.captureArtifactDisk('tpl-a', 'a');
  await ctx.backend.captureArtifactDisk('tpl-b', 'b');
  await ctx.backend.removeImpDisk('a', []);
  await ctx.backend.removeImpDisk('b', []);
  await ctx.backend.waitForReclaim();
  await ctx.backend.removeArtifact('sha256:9f2c');
  await ctx.backend.waitForReclaim();
  await ctx.backend.createImpDisk('c', { kind: 'artifact', key: 'tpl-a' });
  await ctx.backend.createImpDisk('d', { kind: 'artifact', key: 'tpl-b' });

  expect([
    readFileSync(ctx.backend.resolveImpPaths('c').disk, 'utf8'),
    readFileSync(ctx.backend.resolveImpPaths('d').disk, 'utf8'),
  ]).toStrictEqual(['disk of a', 'disk of b']);
});

test('#removeArtifact of an image frees it behind a template that an imp was made from', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.captureArtifactDisk('tpl-1', 'a');
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'tpl-1' });
  await ctx.backend.removeImpDisk('a', []);
  await ctx.backend.removeArtifact('sha256:9f2c');
  await ctx.backend.waitForReclaim();

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  ).toStrictEqual([]);
});

test('#start remounts every disk and image after a container restart', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:9f2c' });

  ctx.fake.restart(true);

  const restarted = ctx.startBackend();

  await restarted.start({
    impIds: new Set(['a', 'b']),
    checkpointIds: new Set(),
    imageDigests: new Set(['sha256:9f2c']),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'a', 'disk'))).toBe('tank/imp/disks/a');
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'b', 'disk'))).toBe('tank/imp/disks/b');
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'images', '9f2c'))).toBe('tank/imp/images/9f2c');
});

test('#start on an older database keeps the newer checkpoints and the disks it does not know', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.createImpDisk('gone', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-kept');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-new');
  await seedLegacyZfsCheckpoint(ctx.host, 'gone', 'cp-g1');

  await ctx.fake.run(['zfs', 'snapshot', 'tank/imp/disks/a@fork-left']);
  await ctx.fake.run(['zfs', 'snapshot', 'tank/imp/disks/gone@fork-left']);

  ctx.fake.restart(true);
  ctx.logs.splice(0);

  const restarted = ctx.startBackend();

  await restarted.start({
    impIds: new Set(['a']),
    checkpointIds: new Set(['cp-kept']),
    imageDigests: new Set(['sha256:9f2c']),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(ctx.fake.listSnapshots()).toStrictEqual([
    'tank/imp/disks/a@cp-kept',
    'tank/imp/disks/a@cp-new',
    'tank/imp/disks/gone@cp-g1',
    'tank/imp/disks/gone@fork-left',
    'tank/imp/images/9f2c@base',
  ]);

  expect(ctx.fake.isDeferred('tank/imp/disks/gone@cp-g1')).toBeFalse();
  expect(ctx.fake.isDeferred('tank/imp/disks/a@cp-new')).toBeFalse();

  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'gone', 'disk'))).toBe(
    'tank/imp/disks/gone',
  );

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  ).toStrictEqual([]);

  expect(ctx.logs.filter((line) => line.startsWith('INFO impd.storage '))).toStrictEqual([
    'INFO impd.storage removed snapshot tank/imp/disks/a@fork-left',
    `INFO impd.storage kept orphan imp gone (tank/imp/disks/gone): 1.0 MiB, created ${ctx.fake.readCreatedAt('tank/imp/disks/gone').toISOString()}, snapshots: cp-g1, fork-left`,
    `INFO impd.storage kept orphan checkpoint cp-new (tank/imp/disks/a@cp-new): 0.1 MiB, created ${ctx.fake.readCreatedAt('tank/imp/disks/a@cp-new').toISOString()}, snapshots: none`,
    'INFO impd.storage kept 2 orphans the database does not name; `impz system gc --orphans --dry-run` lists what `impz system gc --orphans` would retire',
  ]);
});

test('#start after a lost database keeps the checkpoints a restore left in retired', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-old');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-new');

  await ctx.restoreDisk(ctx.backend, 'a/cp-old');
  await ctx.backend.waitForReclaim();

  const retired = ctx.fake.listDatasets().find((name) => name.startsWith('tank/imp/retired/'));

  invariant(retired !== undefined);

  ctx.fake.restart(true);
  ctx.logs.splice(0);

  const restarted = ctx.startBackend();

  await restarted.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  ).toStrictEqual([retired]);

  expect(ctx.fake.listSnapshots()).toIncludeSameMembers([
    `${retired}@cp-old`,
    `${retired}@cp-new`,
    'tank/imp/images/9f2c@base',
  ]);

  expect(ctx.fake.isDeferred(`${retired}@cp-new`)).toBeFalse();

  expect(
    ctx.logs
      .filter((line) => line.startsWith('INFO impd.storage kept orphan'))
      .map((line) => line.split(' (')[0]),
  ).toStrictEqual([
    'INFO impd.storage kept orphan imp a',
    'INFO impd.storage kept orphan image 9f2c',
    'INFO impd.storage kept orphan checkpoint cp-old',
    'INFO impd.storage kept orphan checkpoint cp-new',
  ]);
});

test('#dropUnnamed with orphans retires what a restore left in retired after a lost database', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-old');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-new');

  await ctx.restoreDisk(ctx.backend, 'a/cp-old');
  await ctx.backend.waitForReclaim();

  ctx.fake.restart(true);

  const restarted = ctx.startBackend();

  await restarted.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const retired = await restarted.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: true },
  );

  await restarted.waitForReclaim();

  expect(retired.dropped).toStrictEqual([
    { kind: 'checkpoint', id: 'cp-old' },
    { kind: 'checkpoint', id: 'cp-new' },
    { kind: 'image', id: '9f2c' },
    { kind: 'imp', id: 'a' },
  ]);

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  ).toStrictEqual([]);

  expect(ctx.fake.listSnapshots()).toStrictEqual([]);
});

test('#start after a lost database keeps every disk, image and checkpoint, and logs each', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());
  await seedLegacyZfsImage(ctx.host, 'sha256:7e1d', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-2');

  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'a/cp-1' });

  await seedLegacyZfsCheckpoint(ctx.host, 'b', 'cp-b');

  await ctx.fake.run(['zfs', 'snapshot', 'tank/imp/disks/b@fork-left']);
  await ctx.fake.run(['zfs', 'snapshot', 'tank/imp/disks/a@bk-r1-a']);

  mkdirSync(join(ctx.dataDir, 'mem', 'a'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'mem', 'a', 'mem'), 'memory');

  await ctx.fake.run(['zfs', 'create', 'tank/imp/images/half']);

  mkdirSync(join(ctx.dataDir, 'mem', 'm1'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'mem', 'm1', 'vmstate'), 'vmstate');
  writeFileSync(join(ctx.dataDir, 'mem', 'm1', 'meta.json'), '{}');
  mkdirSync(join(ctx.dataDir, 'imps', 'v1'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'imps', 'v1', 'vm.json'), '{}');

  await ctx.fake.run(['zfs', 'create', 'tank/imp/staging/image-crashed']);

  mkdirSync(join(ctx.dataDir, 'mem', 'done'), { recursive: true });
  mkdirSync(join(ctx.dataDir, 'imps', 'done', 'run'), { recursive: true });

  ctx.fake.restart(true);
  ctx.logs.splice(0);

  const restarted = ctx.startBackend();

  await restarted.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(ctx.fake.listSnapshots()).toStrictEqual([
    'tank/imp/disks/a@bk-r1-a',
    'tank/imp/disks/a@cp-1',
    'tank/imp/disks/a@cp-2',
    'tank/imp/disks/b@cp-b',
    'tank/imp/disks/b@fork-left',
    'tank/imp/images/7e1d@base',
    'tank/imp/images/9f2c@base',
  ]);

  expect(ctx.fake.listSnapshots()).toSatisfyAll((name: string) => !ctx.fake.isDeferred(name));

  expect(
    ctx.fake.listDatasets().filter((name) => /\/(?:disks|images|staging)\//u.test(name)),
  ).toStrictEqual([
    'tank/imp/disks/a',
    'tank/imp/disks/b',
    'tank/imp/images/7e1d',
    'tank/imp/images/9f2c',
    'tank/imp/images/half',
  ]);

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  ).toStrictEqual([]);

  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'a', 'disk'))).toBe('tank/imp/disks/a');
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'b', 'disk'))).toBe('tank/imp/disks/b');
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'images', '7e1d'))).toBe('tank/imp/images/7e1d');
  expect(existsSync(join(ctx.dataDir, 'mem', 'a', 'mem'))).toBeTrue();
  expect(existsSync(join(ctx.dataDir, 'mem', 'm1', 'vmstate'))).toBeTrue();
  expect(existsSync(join(ctx.dataDir, 'imps', 'v1', 'vm.json'))).toBeTrue();
  expect(existsSync(join(ctx.dataDir, 'mem', 'done'))).toBeFalse();
  expect(existsSync(join(ctx.dataDir, 'imps', 'done'))).toBeFalse();

  expect(
    ctx.logs
      .filter((line) => line.startsWith('INFO impd.storage '))
      .map((line) =>
        line.replace(/(?<dir>\(\/[^)]*\): \S+ MiB, )created \S+Z/u, '$<dir>created <birth>'),
      ),
  ).toStrictEqual([
    'INFO impd.storage removed imp done',
    'INFO impd.storage removed memory done',
    `INFO impd.storage kept orphan imp a (tank/imp/disks/a): 1.0 MiB, created ${ctx.fake.readCreatedAt('tank/imp/disks/a').toISOString()}, snapshots: cp-1, cp-2, bk-r1-a`,
    `INFO impd.storage kept orphan imp b (tank/imp/disks/b): 1.0 MiB, created ${ctx.fake.readCreatedAt('tank/imp/disks/b').toISOString()}, snapshots: cp-b, fork-left`,
    `INFO impd.storage kept orphan image 9f2c (tank/imp/images/9f2c): 1.0 MiB, created ${ctx.fake.readCreatedAt('tank/imp/images/9f2c').toISOString()}, snapshots: base`,
    `INFO impd.storage kept orphan image 7e1d (tank/imp/images/7e1d): 1.0 MiB, created ${ctx.fake.readCreatedAt('tank/imp/images/7e1d').toISOString()}, snapshots: base`,
    `INFO impd.storage kept orphan image half (tank/imp/images/half): 1.0 MiB, created ${ctx.fake.readCreatedAt('tank/imp/images/half').toISOString()}, snapshots: none`,
    `INFO impd.storage kept orphan imp v1 (${ctx.dataDir}/imps/v1): 0.0 MiB, created <birth>, snapshots: none`,
    `INFO impd.storage kept orphan memory m1 (${ctx.dataDir}/mem/m1): 0.0 MiB, created <birth>, snapshots: none`,
    'INFO impd.storage kept 7 orphans the database does not name; `impz system gc --orphans --dry-run` lists what `impz system gc --orphans` would retire',
  ]);
});

test('#dropUnnamed without orphans keeps every orphan of a lost database and changes nothing', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());
  await seedLegacyZfsImage(ctx.host, 'sha256:7e1d', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-2');

  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'a/cp-1' });

  await seedLegacyZfsCheckpoint(ctx.host, 'b', 'cp-b');

  await ctx.fake.run(['zfs', 'snapshot', 'tank/imp/disks/b@fork-left']);
  await ctx.fake.run(['zfs', 'snapshot', 'tank/imp/disks/a@bk-r1-a']);

  mkdirSync(join(ctx.dataDir, 'mem', 'a'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'mem', 'a', 'mem'), 'memory');

  await ctx.fake.run(['zfs', 'create', 'tank/imp/images/half']);

  mkdirSync(join(ctx.dataDir, 'mem', 'm1'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'mem', 'm1', 'vmstate'), 'vmstate');
  mkdirSync(join(ctx.dataDir, 'imps', 'v1'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'imps', 'v1', 'vm.json'), '{}');

  ctx.fake.restart(true);

  const restarted = ctx.startBackend();

  await restarted.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const before = ctx.fake.commands.length;

  const swept = await restarted.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: false },
  );

  await restarted.waitForReclaim();

  expect(swept.dropped).toStrictEqual([]);

  expect(swept.kept.map((orphan) => `${orphan.kind} ${orphan.id}`)).toStrictEqual([
    'imp a',
    'imp b',
    'image 9f2c',
    'image 7e1d',
    'image half',
    'imp v1',
    'memory m1',
  ]);

  expect(
    ctx.fake.commands.slice(before).filter((command) => !command.startsWith('zfs list')),
  ).toStrictEqual([]);
});

test('#dropUnnamed removes the stage of a sleep whose operation ended and keeps one that runs', async () => {
  const ctx = setupTest();
  const ended = '01a23d77-ae04-73ab-9ed9-a7fc5be64efa';
  const running = '01a23d77-ae04-73ab-9ed9-a7fc5be64ef8';

  const endedStage = await ctx.backend.openStage(buildSleepStageKey('imp-a', ended));
  const runningStage = await ctx.backend.openStage(buildSleepStageKey('imp-a', running));

  const swept = await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(['imp-a']),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set([running]),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: false },
  );

  expect({
    dropped: swept.dropped,
    isEndedKept: existsSync(endedStage),
    isRunningKept: existsSync(runningStage),
  }).toStrictEqual({
    dropped: [{ kind: 'artifact', id: `imp-a/new-${ended}` }],
    isEndedKept: false,
    isRunningKept: true,
  });
});

test('#dropUnnamed with orphans in a dry run lists each orphan of a lost database and changes nothing', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());
  await seedLegacyZfsImage(ctx.host, 'sha256:7e1d', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-2');

  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'a/cp-1' });

  await seedLegacyZfsCheckpoint(ctx.host, 'b', 'cp-b');

  await ctx.fake.run(['zfs', 'snapshot', 'tank/imp/disks/b@fork-left']);
  await ctx.fake.run(['zfs', 'snapshot', 'tank/imp/disks/a@bk-r1-a']);

  mkdirSync(join(ctx.dataDir, 'mem', 'a'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'mem', 'a', 'mem'), 'memory');

  await ctx.fake.run(['zfs', 'create', 'tank/imp/images/half']);

  mkdirSync(join(ctx.dataDir, 'mem', 'm1'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'mem', 'm1', 'vmstate'), 'vmstate');
  mkdirSync(join(ctx.dataDir, 'imps', 'v1'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'imps', 'v1', 'vm.json'), '{}');

  ctx.fake.restart(true);

  const restarted = ctx.startBackend();

  await restarted.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const snapshotsBefore = ctx.fake.listSnapshots();

  const listed = await restarted.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      }),
    { isDryRun: true, isOrphans: true },
  );

  expect(listed).toStrictEqual({
    dropped: [
      { kind: 'checkpoint', id: 'cp-1' },
      { kind: 'checkpoint', id: 'cp-2' },
      { kind: 'checkpoint', id: 'cp-b' },
      { kind: 'snapshot', id: 'tank/imp/disks/b@fork-left' },
      { kind: 'snapshot', id: 'tank/imp/disks/a@bk-r1-a' },
      { kind: 'image', id: '9f2c' },
      { kind: 'image', id: '7e1d' },
      { kind: 'image', id: 'half' },
      { kind: 'imp', id: 'a' },
      { kind: 'imp', id: 'b' },
      { kind: 'imp', id: 'v1' },
      { kind: 'memory', id: 'a' },
      { kind: 'memory', id: 'm1' },
    ],
    kept: [],
  });

  expect(ctx.fake.listSnapshots()).toStrictEqual(snapshotsBefore);
});

test('#dropUnnamed with orphans retires every orphan of a lost database', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());
  await seedLegacyZfsImage(ctx.host, 'sha256:7e1d', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-2');

  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'a/cp-1' });

  await seedLegacyZfsCheckpoint(ctx.host, 'b', 'cp-b');

  await ctx.fake.run(['zfs', 'snapshot', 'tank/imp/disks/b@fork-left']);
  await ctx.fake.run(['zfs', 'snapshot', 'tank/imp/disks/a@bk-r1-a']);

  mkdirSync(join(ctx.dataDir, 'mem', 'a'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'mem', 'a', 'mem'), 'memory');

  await ctx.fake.run(['zfs', 'create', 'tank/imp/images/half']);

  mkdirSync(join(ctx.dataDir, 'mem', 'm1'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'mem', 'm1', 'vmstate'), 'vmstate');
  mkdirSync(join(ctx.dataDir, 'imps', 'v1'), { recursive: true });
  writeFileSync(join(ctx.dataDir, 'imps', 'v1', 'vm.json'), '{}');

  ctx.fake.restart(true);

  const restarted = ctx.startBackend();

  await restarted.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const retired = await restarted.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: true },
  );

  await restarted.waitForReclaim();

  expect(retired).toStrictEqual({
    dropped: [
      { kind: 'checkpoint', id: 'cp-1' },
      { kind: 'checkpoint', id: 'cp-2' },
      { kind: 'checkpoint', id: 'cp-b' },
      { kind: 'snapshot', id: 'tank/imp/disks/b@fork-left' },
      { kind: 'snapshot', id: 'tank/imp/disks/a@bk-r1-a' },
      { kind: 'image', id: '9f2c' },
      { kind: 'image', id: '7e1d' },
      { kind: 'image', id: 'half' },
      { kind: 'imp', id: 'a' },
      { kind: 'imp', id: 'b' },
      { kind: 'imp', id: 'v1' },
      { kind: 'memory', id: 'a' },
      { kind: 'memory', id: 'm1' },
    ],
    kept: [],
  });

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  ).toStrictEqual([]);

  expect(ctx.fake.listSnapshots()).toStrictEqual([]);

  expect(
    ctx.fake.listDatasets().filter((name) => /\/(?:disks|images)\//u.test(name)),
  ).toStrictEqual([]);

  expect(readdirSync(join(ctx.dataDir, 'mem'))).toStrictEqual([]);
  expect(readdirSync(join(ctx.dataDir, 'imps'))).toStrictEqual([]);
});

test('#dropUnnamed in a dry run lists the memory of an imp long gone and keeps an unnamed disk', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-lost');

  mkdirSync(join(ctx.dataDir, 'mem', 'gone'), { recursive: true });

  const listed = await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(['a']),
        checkpointIds: new Set(['cp-1']),
        imageDigests: new Set(['sha256:9f2c']),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      }),
    { isDryRun: true, isOrphans: false },
  );

  expect(listed).toStrictEqual({
    dropped: [{ kind: 'memory', id: 'gone' }],
    kept: [
      {
        kind: 'imp',
        id: 'b',
        location: 'tank/imp/disks/b',
        bytes: 1_048_576,
        createdAt: ctx.fake.readCreatedAt('tank/imp/disks/b'),
        snapshots: [],
      },
      {
        kind: 'checkpoint',
        id: 'cp-lost',
        location: 'tank/imp/disks/a@cp-lost',
        bytes: 65_536,
        createdAt: ctx.fake.readCreatedAt('tank/imp/disks/a@cp-lost'),
        snapshots: [],
      },
    ],
  });

  expect(existsSync(join(ctx.dataDir, 'mem', 'gone'))).toBeTrue();
});

test('#dropUnnamed drops what a crash left, keeps an unnamed disk and leaves staging alone', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-lost');

  await ctx.fake.run(['zfs', 'create', 'tank/imp/staging/image-now']);

  mkdirSync(join(ctx.dataDir, 'mem', 'gone'), { recursive: true });

  const dropped = await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(['a']),
        checkpointIds: new Set(['cp-1']),
        imageDigests: new Set(['sha256:9f2c']),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: false },
  );

  await ctx.backend.waitForReclaim();

  expect(dropped).toStrictEqual({
    dropped: [{ kind: 'memory', id: 'gone' }],
    kept: [
      {
        kind: 'imp',
        id: 'b',
        location: 'tank/imp/disks/b',
        bytes: 1_048_576,
        createdAt: ctx.fake.readCreatedAt('tank/imp/disks/b'),
        snapshots: [],
      },
      {
        kind: 'checkpoint',
        id: 'cp-lost',
        location: 'tank/imp/disks/a@cp-lost',
        bytes: 65_536,
        createdAt: ctx.fake.readCreatedAt('tank/imp/disks/a@cp-lost'),
        snapshots: [],
      },
    ],
  });

  expect(ctx.fake.listDatasets()).toIncludeAllMembers([
    'tank/imp/disks/a',
    'tank/imp/disks/b',
    'tank/imp/staging/image-now',
  ]);

  expect(existsSync(join(ctx.dataDir, 'mem', 'gone'))).toBeFalse();
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'b', 'disk'))).toBe('tank/imp/disks/b');

  expect(ctx.fake.listSnapshots()).toIncludeAllMembers([
    'tank/imp/disks/a@cp-1',
    'tank/imp/disks/a@cp-lost',
  ]);
});

test('#dropUnnamed with orphans retires an unnamed disk and checkpoint and leaves staging alone', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-lost');

  await ctx.fake.run(['zfs', 'create', 'tank/imp/staging/image-now']);

  const retired = await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(['a']),
        checkpointIds: new Set(['cp-1']),
        imageDigests: new Set(['sha256:9f2c']),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: true },
  );

  await ctx.backend.waitForReclaim();

  expect(retired).toStrictEqual({
    dropped: [
      { kind: 'checkpoint', id: 'cp-lost' },
      { kind: 'imp', id: 'b' },
    ],
    kept: [],
  });

  expect(ctx.fake.listSnapshots()).not.toContain('tank/imp/disks/a@cp-lost');
  expect(ctx.fake.listDatasets()).not.toContain('tank/imp/disks/b');
  expect(existsSync(join(ctx.dataDir, 'imps', 'b'))).toBeFalse();
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'a', 'disk'))).toBe('tank/imp/disks/a');
  expect(ctx.fake.listDatasets()).toContain('tank/imp/staging/image-now');
});

test('#readUsage reads the pool usage of the root dataset', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const usage = await ctx.backend.readUsage();

  expect(usage).toStrictEqual({ usedBytes: 1_073_741_824, availableBytes: 9_663_676_416 });
});

test('#removeImpDisk lets a checkpoint and a fork of the promote target run while its reclaim waits on the promote', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.createImpDisk('b', { kind: 'imp', impId: 'a' });

  const block = ctx.fake.blockBefore((command) => command.startsWith('zfs promote'));

  await ctx.backend.removeImpDisk('a', []);

  await block.reached;

  await Promise.all([
    ctx.backend.captureArtifactDisk('cp-frozen', 'b'),
    ctx.backend.createImpDisk('c', { kind: 'imp', impId: 'b' }),
  ]);

  const hasPromoted = ctx.fake.commands.some((command) => command.startsWith('zfs promote'));

  block.release();

  await ctx.backend.waitForReclaim();

  expect(hasPromoted).toBeFalse();

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  ).toStrictEqual([]);

  expect(ctx.fake.listDatasets()).toContain('tank/imp/artifacts/cp-frozen');
  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'c', 'disk'))).toBe('tank/imp/disks/c');
});

test('#start drops an image build a crash cut short, with its mount dir', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await ctx.fake.run(['zfs', 'create', 'tank/imp/staging/image-crashed']);

  mkdirSync(join(ctx.dataDir, 'staging', 'image-crashed'), { recursive: true });

  await ctx.fake.run([
    'mount',
    '-t',
    'zfs',
    'tank/imp/staging/image-crashed',
    join(ctx.dataDir, 'staging', 'image-crashed'),
  ]);

  ctx.fake.restart(true);

  const restarted = ctx.startBackend();
  const lines = captureImpdLogs();

  await restarted.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(lines).toStrictEqual([
    'INFO impd.zfs destroyed tank/imp/staging/image-crashed, a clone or build a crash cut short',
  ]);

  expect(ctx.fake.listDatasets()).not.toContain('tank/imp/staging/image-crashed');
  expect(existsSync(join(ctx.dataDir, 'staging', 'image-crashed'))).toBeFalse();
});

test('#openBackupTree mounts read-only clones of the copy, checkpoints and image', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'saved disk');

  await ctx.backend.captureArtifactDisk('bk-r1-a', 'a');

  const tree = await ctx.backend.openBackupTree({
    imps: [{ impId: 'a', key: 'bk-r1-a', checkpoints: [{ id: 'cp-1', key: 'a/cp-1' }] }],
    images: [{ digest: 'sha256:9f2c', key: 'sha256:9f2c' }],
  });

  ctx.stack.defer(() => tree.close());

  expect([...tree.impIds]).toStrictEqual(['a']);
  expect([...tree.checkpointIds]).toStrictEqual(['cp-1']);
  expect([...tree.imageDigests]).toStrictEqual(['sha256:9f2c']);

  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'backup', 'tree', 'imps', 'a', 'disk'))).toBe(
    'tank/imp/staging/bk-a',
  );

  expect(
    ctx.fake.readMountedAt(join(ctx.dataDir, 'backup', 'tree', 'imps', 'a', 'checkpoints', 'cp-1')),
  ).toBe('tank/imp/staging/bkc-cp-1');

  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'backup', 'tree', 'images', '9f2c'))).toBe(
    'tank/imp/staging/bki-9f2c',
  );

  expect(ctx.fake.readProperty('tank/imp/staging/bk-a', 'readonly')).toBe('on');

  expect(
    [
      join(ctx.dataDir, 'backup', 'tree', 'imps', 'a', 'disk'),
      join(ctx.dataDir, 'backup', 'tree', 'imps', 'a', 'checkpoints', 'cp-1'),
      join(ctx.dataDir, 'backup', 'tree', 'images', '9f2c'),
    ].filter((directory) => !ctx.fake.isReadOnlyAt(directory)),
  ).toStrictEqual([]);

  expect(ctx.fake.isReadOnlyAt(join(ctx.dataDir, 'imps', 'a', 'disk'))).toBeFalse();
  expect(ctx.fake.listSnapshots()).toContain('tank/imp/artifacts/bk-r1-a@base');
});

test('#readDiskOrigins names the checkpoint that each imp disk was cloned from', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');

  await ctx.backend.createImpDisk('c', { kind: 'artifact', key: 'a/cp-1' });

  const origins = await ctx.backend.readDiskOrigins();

  expect(origins).toStrictEqual([{ impId: 'c', checkpointId: 'cp-1' }]);
});

test('#openBackupTree takes a checkpoint made as a new artifact, which has no base snapshot yet', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.captureArtifactDisk('cp-new', 'a');

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'saved disk');

  await ctx.backend.captureArtifactDisk('bk-r1-a', 'a');

  const tree = await ctx.backend.openBackupTree({
    imps: [{ impId: 'a', key: 'bk-r1-a', checkpoints: [{ id: 'cp-new', key: 'cp-new' }] }],
    images: [],
  });

  ctx.stack.defer(() => tree.close());

  expect([...tree.checkpointIds]).toStrictEqual(['cp-new']);
});

test('#openBackupTree takes one clone of an image that two names share', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'saved disk');

  await ctx.backend.captureArtifactDisk('bk-r1-a', 'a');

  const tree = await ctx.backend.openBackupTree({
    imps: [{ impId: 'a', key: 'bk-r1-a', checkpoints: [] }],
    images: [
      { digest: 'sha256:9f2c', key: 'sha256:9f2c' },
      { digest: 'sha256:9f2c', key: 'sha256:9f2c' },
    ],
  });

  ctx.stack.defer(() => tree.close());

  expect([...tree.imageDigests]).toStrictEqual(['sha256:9f2c']);
});

test('#openBackupTree removes its projection at close and leaves the held disk', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'saved disk');

  await ctx.backend.captureArtifactDisk('bk-r1-a', 'a');

  const tree = await ctx.backend.openBackupTree({
    imps: [{ impId: 'a', key: 'bk-r1-a', checkpoints: [{ id: 'cp-1', key: 'a/cp-1' }] }],
    images: [{ digest: 'sha256:9f2c', key: 'sha256:9f2c' }],
  });

  ctx.stack.defer(() => tree.close());

  await tree.close();

  expect(ctx.fake.listDatasets().filter((name) => name.includes('/staging/'))).toStrictEqual([]);
  expect(ctx.fake.listSnapshots()).toContain('tank/imp/artifacts/bk-r1-a@base');

  expect(
    ctx.fake.readMountedAt(join(ctx.dataDir, 'backup', 'tree', 'imps', 'a', 'disk')),
  ).toBeNull();
});

test('#removeImpDisk keeps the captured bytes while the backup tree is open', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'saved disk');

  await ctx.backend.captureArtifactDisk('bk-r1-a', 'a');

  const tree = await ctx.backend.openBackupTree({
    imps: [{ impId: 'a', key: 'bk-r1-a', checkpoints: [{ id: 'cp-1', key: 'a/cp-1' }] }],
    images: [{ digest: 'sha256:9f2c', key: 'sha256:9f2c' }],
  });

  ctx.stack.defer(() => tree.close());

  await ctx.backend.removeImpDisk('a', [{ id: 'cp-1', key: 'a/cp-1', isPinned: false }]);
  await ctx.backend.waitForReclaim();

  const treeDisk = join(ctx.dataDir, 'backup', 'tree', 'imps', 'a', 'disk', 'rootfs.ext4');
  const archived = readFileSync(treeDisk, 'utf8');

  const promotesWhileOpen = ctx.fake.commands.filter((command) =>
    command.startsWith('zfs promote tank/imp/staging/'),
  );

  await tree.close();
  await ctx.backend.removeArtifact('bk-r1-a');
  await ctx.backend.waitForReclaim();

  expect(archived).toBe('saved disk');
  expect(promotesWhileOpen).toStrictEqual([]);

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  ).toStrictEqual([]);

  expect(ctx.fake.listDatasets().filter((name) => name.includes('/staging/'))).toStrictEqual([]);
});

test('#openBackupTree leaves out storage removed since the database copy', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'saved disk');

  await ctx.backend.captureArtifactDisk('bk-r1-a', 'a');
  await ctx.backend.removeArtifact('a/cp-1');

  const tree = await ctx.backend.openBackupTree({
    imps: [
      { impId: 'a', key: 'bk-r1-a', checkpoints: [{ id: 'cp-1', key: 'a/cp-1' }] },
      { impId: 'gone', key: 'bk-r1-gone', checkpoints: [] },
    ],
    images: [{ digest: 'sha256:9f2c', key: 'sha256:9f2c' }],
  });

  ctx.stack.defer(() => tree.close());

  expect([...tree.impIds]).toStrictEqual(['a']);
  expect([...tree.checkpointIds]).toStrictEqual([]);
});

test('#openBackupTree refuses a tree in which a mount is still in place', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'saved disk');

  await ctx.backend.captureArtifactDisk('bk-r1-a', 'a');

  mkdirSync(join(ctx.dataDir, 'backup', 'tree', 'imps', 'a', 'disk'), { recursive: true });

  await ctx.fake.run([
    'mount',
    '-t',
    'zfs',
    'tank/imp/disks/a',
    join(ctx.dataDir, 'backup', 'tree', 'imps', 'a', 'disk'),
  ]);

  await expect(
    ctx.backend.openBackupTree({
      imps: [{ impId: 'a', key: 'bk-r1-a', checkpoints: [] }],
      images: [],
    }),
  ).rejects.toThrowWithMessage(
    Error,
    `zfs: ${join(ctx.dataDir, 'backup', 'tree', 'imps', 'a', 'disk')} in the backup tree is still mounted`,
  );
});

test('#start drops the clones and copies of a backup run a crash cut short', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'saved disk');

  await ctx.backend.captureArtifactDisk('bk-r1-a', 'a');
  await ctx.fake.run(['zfs', 'snapshot', 'tank/imp/disks/a@bk-r2-a']);

  await ctx.backend.openBackupTree({
    imps: [{ impId: 'a', key: 'bk-r1-a', checkpoints: [{ id: 'cp-1', key: 'a/cp-1' }] }],
    images: [{ digest: 'sha256:9f2c', key: 'sha256:9f2c' }],
  });

  ctx.fake.restart(false);

  const restarted = ctx.startBackend();

  await restarted.start({
    impIds: new Set(['a']),
    checkpointIds: new Set(['cp-1']),
    imageDigests: new Set(['sha256:9f2c']),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  expect(ctx.fake.listDatasets().filter((name) => name.includes('/staging/'))).toStrictEqual([]);
  expect(ctx.fake.listSnapshots().filter((name) => name.includes('@bk-'))).toStrictEqual([]);

  expect(
    ctx.fake.readMountedAt(join(ctx.dataDir, 'backup', 'tree', 'imps', 'a', 'disk')),
  ).toBeNull();
});

test('#openBackupTree releases what it made when it fails to open', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-1');

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'saved disk');

  await ctx.backend.captureArtifactDisk('bk-r1-a', 'a');

  ctx.fake.failOnce((command) => command.includes('staging/bki-'));

  await expect(
    ctx.backend.openBackupTree({
      imps: [{ impId: 'a', key: 'bk-r1-a', checkpoints: [{ id: 'cp-1', key: 'a/cp-1' }] }],
      images: [{ digest: 'sha256:9f2c', key: 'sha256:9f2c' }],
    }),
  ).rejects.toThrow(/^zfs clone .+ tank\/imp\/staging\/bki-9f2c exited 1: /u);

  expect(ctx.fake.listDatasets().filter((name) => name.includes('/staging/'))).toStrictEqual([]);
  expect(ctx.fake.listSnapshots().filter((name) => name.includes('@bk-'))).toStrictEqual([]);
});

test('#openBackupTree logs a release that fails after it fails to open', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'saved disk');

  await ctx.backend.captureArtifactDisk('bk-r1-a', 'a');

  ctx.fake.failOnce((command) => command.includes('staging/bki-'));
  ctx.fake.failOnce((command) => command === 'zfs destroy tank/imp/staging/bk-a');

  const lines = captureImpdLogs();

  await expect(
    ctx.backend.openBackupTree({
      imps: [{ impId: 'a', key: 'bk-r1-a', checkpoints: [] }],
      images: [{ digest: 'sha256:9f2c', key: 'sha256:9f2c' }],
    }),
  ).rejects.toThrow(/^zfs clone .+ tank\/imp\/staging\/bki-9f2c exited 1: /u);

  expect(lines).toStrictEqual([
    'WARNING impd.zfs could not close the backup tree: zfs destroy tank/imp/staging/bk-a exited 1: fake zfs: zfs destroy tank/imp/staging/bk-a failed',
  ]);
});

test('#openBackupTree retries an unmount that stopped the previous close', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  writeFileSync(ctx.backend.resolveImpPaths('a').disk, 'saved disk');

  await ctx.backend.captureArtifactDisk('bk-retry-a', 'a');

  const request = { imps: [{ impId: 'a', key: 'bk-retry-a', checkpoints: [] }], images: [] };

  const first = await ctx.backend.openBackupTree(request);

  ctx.fake.failOnce((command) => command.includes('umount') && command.endsWith('/a/disk'));

  await expect(first.close()).rejects.toThrow(/umount/u);

  const second = await ctx.backend.openBackupTree(request);

  await second.close();

  expect([...second.impIds]).toStrictEqual(['a']);

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/staging/bk-')),
  ).toStrictEqual([]);
});

test.each([{ cut: 'before' }, { cut: 'after' }] as const)(
  '#openBackupTree releases a projection when the clone reports failure $cut it creates the dataset',
  async (row) => {
    const ctx = setupTest();
    const clone = 'tank/imp/staging/bk-a';
    let failsOnce = true;
    let leftDataset = false;

    const backend = ctx.startBackend(async (argv, options) => {
      if (failsOnce && argv[0] === 'zfs' && argv[1] === 'clone' && argv.at(-1) === clone) {
        failsOnce = false;

        if (row.cut === 'after') {
          await ctx.fake.run(argv, options);
        }

        leftDataset = ctx.fake.listDatasets().includes(clone);

        return { exitCode: 1, stdout: '', stderr: 'clone reply lost' };
      }

      return ctx.fake.run(argv, options);
    });

    const projection = await ctx.prepareBackupProjection(backend);

    await expect(backend.openBackupTree(projection.request)).rejects.toThrow('clone reply lost');

    expect(leftDataset).toBe(row.cut === 'after');
    expect(ctx.fake.listDatasets()).not.toContain(clone);
    expect(ctx.fake.readMountedAt(projection.mounted)).toBeNull();

    const tree = await backend.openBackupTree(projection.request);

    const bytes = readFileSync(join(projection.mounted, 'rootfs.ext4'), 'utf8');

    await tree.close();

    expect(bytes).toBe('captured disk');
    expect(ctx.fake.listDatasets()).not.toContain(clone);
  },
);

test('#openBackupTree continues before and after restart when destroy removed the dataset but lost its reply', async () => {
  const ctx = setupTest();
  const clone = 'tank/imp/staging/bk-a';

  const backend = ctx.startBackend(async (argv, options) => {
    const result = await ctx.fake.run(argv, options);

    return argv.join(' ') === `zfs destroy ${clone}` && result.exitCode === 0
      ? { ...result, exitCode: 1, stderr: 'destroy reply lost' }
      : result;
  });

  const projection = await ctx.prepareBackupProjection(backend);
  const first = await backend.openBackupTree(projection.request);
  const closed = await toSettledResult(first.close());

  expect(ctx.fake.listDatasets()).not.toContain(clone);
  expect(ctx.fake.readMountedAt(projection.mounted)).toBeNull();

  const next = await backend.openBackupTree(projection.request);

  await next.close();

  ctx.fake.restart(false);

  const restarted = ctx.startBackend();

  await restarted.start(projection.live);

  const recovered = await restarted.openBackupTree(projection.request);

  const bytes = readFileSync(join(projection.mounted, 'rootfs.ext4'), 'utf8');

  await recovered.close();

  expect(closed.status).toBe('fulfilled');
  expect(bytes).toBe('captured disk');
  expect(ctx.fake.listDatasets()).not.toContain(clone);
});

test('#openBackupTree refuses to reuse a dataset that failed to destroy until restart reclaims it', async () => {
  const ctx = setupTest();
  const clone = 'tank/imp/staging/bk-a';

  const backend = ctx.startBackend((argv, options) =>
    argv.join(' ') === `zfs destroy ${clone}`
      ? Promise.resolve({ exitCode: 1, stdout: '', stderr: 'destroy failed before removing data' })
      : ctx.fake.run(argv, options),
  );

  const projection = await ctx.prepareBackupProjection(backend);
  const first = await backend.openBackupTree(projection.request);

  await expect(first.close()).rejects.toThrow('destroy failed before removing data');

  await expect(backend.openBackupTree(projection.request)).rejects.toThrow(
    'destroy failed before removing data',
  );

  expect(ctx.fake.listDatasets()).toContain(clone);
  expect(ctx.fake.readMountedAt(projection.mounted)).toBeNull();

  ctx.fake.restart(false);

  const restarted = ctx.startBackend();

  await restarted.start(projection.live);

  expect(ctx.fake.listDatasets()).not.toContain(clone);

  const recovered = await restarted.openBackupTree(projection.request);

  const bytes = readFileSync(join(projection.mounted, 'rootfs.ext4'), 'utf8');

  await recovered.close();

  expect(bytes).toBe('captured disk');
  expect(ctx.fake.listDatasets()).not.toContain(clone);
});

test('#measureUsage counts the checkpoints a restore retired against the imp', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-old');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-new');

  await ctx.restoreDisk(ctx.backend, 'a/cp-old');
  await ctx.backend.createImpDisk('c', { kind: 'artifact', key: 'sha256:9f2c' });

  const usage = await ctx.backend.measureUsage([
    { impId: 'a', checkpointIds: ['cp-old', 'cp-new'], sleepKeys: [] },
    { impId: 'c', checkpointIds: [], sleepKeys: [] },
  ]);

  expect(usage.imps.get('a')).toStrictEqual({
    exclusiveBytes: 2_097_152,
    sharedBytes: 2_097_152,
    isUpperBound: false,
  });

  expect(usage.imps.get('c')).toStrictEqual({
    exclusiveBytes: 1_048_576,
    sharedBytes: 2_097_152,
    isUpperBound: false,
  });
});

test('#measureUsage gives an upper bound for an imp a fork shares blocks with', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-old');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-new');

  await ctx.restoreDisk(ctx.backend, 'a/cp-old');
  await ctx.backend.createImpDisk('c', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'a/cp-new' });

  const usage = await ctx.backend.measureUsage([
    { impId: 'a', checkpointIds: ['cp-old', 'cp-new'], sleepKeys: [] },
    { impId: 'c', checkpointIds: [], sleepKeys: [] },
  ]);

  expect(usage.imps.get('a')?.isUpperBound).toBeTrue();
  expect(usage.imps.get('c')?.isUpperBound).toBeFalse();
});

test('#openMoveSource reads a move to XFS from read-only clones that a GC leaves while the move holds them', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-one');

  const source = await ctx.backend.openMoveSource([{ id: 'cp-one', key: 'a/cp-one' }]);

  const closing: { done: Promise<void> | null } = { done: null };

  ctx.stack.defer(() => (closing.done ??= source.close()));

  const swept = await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(['a']),
        checkpointIds: new Set(['cp-one']),
        imageDigests: new Set(['sha256:9f2c']),
        artifactKeys: new Set(),
        openOperationIds: new Set(),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: true },
  );

  const isReadOnly = source.checkpointPaths.map((path) => ctx.fake.isReadOnlyAt(dirname(path)));

  await (closing.done ??= source.close());

  expect(swept).toStrictEqual({ dropped: [], kept: [] });
  expect(isReadOnly).toStrictEqual([true]);
  expect(ctx.fake.listDatasets().filter((name) => name.includes('/staging/'))).toStrictEqual([]);
  expect(ctx.fake.listSnapshots().filter((name) => name.includes('@mv-'))).toStrictEqual([]);
});

test('#openMoveSource tries every clone when one destroy fails, and removes the one left on the next close', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  for (const id of ['cp-one', 'cp-two', 'cp-three']) {
    await seedLegacyZfsCheckpoint(ctx.host, 'a', id);
  }

  const source = await ctx.backend.openMoveSource([
    { id: 'cp-one', key: 'a/cp-one' },
    { id: 'cp-two', key: 'a/cp-two' },
    { id: 'cp-three', key: 'a/cp-three' },
  ]);

  ctx.fake.failOnce((command) => command.startsWith('zfs destroy') && command.includes('/mv-'));

  const closed = source.close();

  await expect(closed).rejects.toThrow();

  const left = ctx.fake.listDatasets().filter((name) => name.includes('/mv-'));

  await source.close();

  const after = ctx.fake.listDatasets().filter((name) => name.includes('/mv-'));

  expect({ left: left.length, after }).toStrictEqual({ left: 1, after: [] });
});

test('#openMoveSource removes only the folder of a clone on the next close when the first destroyed it and kept its folder', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-one');

  const source = await ctx.backend.openMoveSource([{ id: 'cp-one', key: 'a/cp-one' }]);

  const [path] = source.checkpointPaths;

  invariant(path !== undefined, 'the source has the checkpoint');

  const directory = dirname(path);

  const destroy = ctx.fake.blockBefore(
    (command) => command.startsWith('zfs destroy') && command.includes('/mv-'),
  );

  const closed = source.close();

  await destroy.reached;

  // rmdir refuses a folder that isn't empty, even for root, so a file put in the clone's mount
  // folder after its unmount keeps the folder once the destroy goes through
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'left'), '');

  destroy.release();

  await expect(closed).rejects.toThrow();

  rmSync(join(directory, 'left'));

  await source.close();

  expect({
    isFolderLeft: existsSync(directory),
    clones: ctx.fake.listDatasets().filter((name) => name.includes('/mv-')),
  }).toStrictEqual({ isFolderLeft: false, clones: [] });
});

test('#removeImpDisk logs a busy dataset once while a kernel oops holds it, not on each pass', async () => {
  const ctx = setupTest();

  const backend = createZfsBackend({
    streams: createStreamRunner(),
    dataDir: ctx.dataDir,
    root: 'tank/imp',
    run: ctx.fake.run,
    readMounts: ctx.fake.readMounts,
    readModuleVersion: () => '2.4.4',
    isKernelOopsed: () => true,
  });

  ctx.stack.defer(() => backend.waitForReclaim());

  await backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:9f2c' });

  const block = ctx.fake.blockBefore((command) => command.startsWith('zfs destroy'));

  await backend.removeImpDisk('a', []);

  await block.reached;

  const retired = ctx.fake.listDatasets().find((name) => name.startsWith('tank/imp/retired/'));

  invariant(retired !== undefined);

  await ctx.fake.run(['mount', '-t', 'zfs', retired, join(ctx.dataDir, 'held')]);

  block.release();

  await backend.waitForReclaim();
  await backend.removeImpDisk('b', []);
  await backend.waitForReclaim();

  const failures = ctx.logs.filter((line) => line.includes('reclaim failed'));

  expect(failures).toStrictEqual([
    `WARNING impd.zfs reclaim failed: zfs destroy ${retired} exited 1: cannot destroy '${retired}': dataset is busy; a kernel oops holds ${retired} until the host reboots, so impd logs it once`,
  ]);
});

test('#removeImpDisk logs a busy dataset on each pass while the kernel has not oopsed', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:9f2c' });

  const block = ctx.fake.blockBefore((command) => command.startsWith('zfs destroy'));

  await ctx.backend.removeImpDisk('a', []);

  await block.reached;

  const retired = ctx.fake.listDatasets().find((name) => name.startsWith('tank/imp/retired/'));

  invariant(retired !== undefined);

  await ctx.fake.run(['mount', '-t', 'zfs', retired, join(ctx.dataDir, 'held')]);

  block.release();

  await ctx.backend.waitForReclaim();
  await ctx.backend.removeImpDisk('b', []);
  await ctx.backend.waitForReclaim();

  const failures = ctx.logs.filter((line) => line.includes('reclaim failed'));

  expect(failures).toHaveLength(2);
});

test.skipIf(readZfsTestPool() === null)(
  'it gives an imp cloned from an image the bytes of the image',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a']),
      checkpointIds: new Set(),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });

    expect(readFileSync(pool.backend.resolveImpPaths('a').disk, 'utf8')).toBe('image');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it restores the bytes of an older checkpoint over later writes',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a']),
      checkpointIds: new Set(['cp-one', 'cp-two']),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });

    writeSyncedFile(pool.backend.resolveImpPaths('a').disk, 'one');

    await seedLegacyZfsCheckpoint(pool.host, 'a', 'cp-one');

    writeSyncedFile(pool.backend.resolveImpPaths('a').disk, 'two');

    await seedLegacyZfsCheckpoint(pool.host, 'a', 'cp-two');

    writeSyncedFile(pool.backend.resolveImpPaths('a').disk, 'three');

    await ctx.restoreDisk(pool.backend, 'a/cp-one');

    expect(readFileSync(pool.backend.resolveImpPaths('a').disk, 'utf8')).toBe('one');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it restores a newer checkpoint after a restore of an older one',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a']),
      checkpointIds: new Set(['cp-one', 'cp-two']),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });

    writeSyncedFile(pool.backend.resolveImpPaths('a').disk, 'one');

    await seedLegacyZfsCheckpoint(pool.host, 'a', 'cp-one');

    writeSyncedFile(pool.backend.resolveImpPaths('a').disk, 'two');

    await seedLegacyZfsCheckpoint(pool.host, 'a', 'cp-two');

    writeSyncedFile(pool.backend.resolveImpPaths('a').disk, 'three');

    await ctx.restoreDisk(pool.backend, 'a/cp-one');
    await ctx.restoreDisk(pool.backend, 'a/cp-two');

    expect(readFileSync(pool.backend.resolveImpPaths('a').disk, 'utf8')).toBe('two');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it keeps the bytes of a fork of an imp and of a checkpoint once their source goes',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a', 'b', 'c']),
      checkpointIds: new Set(['cp-one', 'cp-two']),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });

    writeSyncedFile(pool.backend.resolveImpPaths('a').disk, 'one');

    await seedLegacyZfsCheckpoint(pool.host, 'a', 'cp-one');

    writeSyncedFile(pool.backend.resolveImpPaths('a').disk, 'two');

    await seedLegacyZfsCheckpoint(pool.host, 'a', 'cp-two');

    writeSyncedFile(pool.backend.resolveImpPaths('a').disk, 'three');

    await ctx.restoreDisk(pool.backend, 'a/cp-one');
    await ctx.restoreDisk(pool.backend, 'a/cp-two');
    await pool.backend.createImpDisk('b', { kind: 'imp', impId: 'a' });
    await pool.backend.createImpDisk('c', { kind: 'artifact', key: 'a/cp-one' });

    await pool.backend.removeImpDisk('a', [
      { id: 'cp-one', key: 'a/cp-one', isPinned: false },
      { id: 'cp-two', key: 'a/cp-two', isPinned: false },
    ]);

    expect(readFileSync(pool.backend.resolveImpPaths('b').disk, 'utf8')).toBe('two');
    expect(readFileSync(pool.backend.resolveImpPaths('c').disk, 'utf8')).toBe('one');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it reclaims every fork and retired disk once the imps are gone',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a', 'b', 'c']),
      checkpointIds: new Set(['cp-one', 'cp-two']),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });

    await seedLegacyZfsCheckpoint(pool.host, 'a', 'cp-one');
    await seedLegacyZfsCheckpoint(pool.host, 'a', 'cp-two');

    await ctx.restoreDisk(pool.backend, 'a/cp-one');
    await pool.backend.createImpDisk('b', { kind: 'imp', impId: 'a' });
    await pool.backend.createImpDisk('c', { kind: 'artifact', key: 'a/cp-one' });

    await pool.backend.removeImpDisk('a', [
      { id: 'cp-one', key: 'a/cp-one', isPinned: false },
      { id: 'cp-two', key: 'a/cp-two', isPinned: false },
    ]);

    await pool.backend.removeImpDisk('b', []);
    await pool.backend.removeImpDisk('c', []);
    await pool.backend.waitForReclaim();

    const left = await runChecked(
      ['zfs', 'list', '-H', '-r', '-t', 'all', '-o', 'name', pool.root],
      {},
      runCommand,
    );

    expect(left.trim().split('\n')).toIncludeSameMembers([
      pool.root,
      `${pool.root}/artifacts`,
      `${pool.root}/disks`,
      `${pool.root}/images`,
      `${pool.root}/images/real`,
      `${pool.root}/images/real@base`,
      `${pool.root}/mem`,
      `${pool.root}/reserve`,
      `${pool.root}/retired`,
      `${pool.root}/staging`,
    ]);
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it keeps the imps of a template whole after the source and the template go',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a', 'b', 'c']),
      checkpointIds: new Set(['cp-one']),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });

    writeSyncedFile(pool.backend.resolveImpPaths('a').disk, 'golden');

    await seedLegacyZfsCheckpoint(pool.host, 'a', 'cp-one');

    await pool.backend.captureArtifactDisk('tpl-1', 'a');

    writeFileSync(join(pool.dataDir, 'artifacts', 'tpl-1', 'config.json'), '{}');
    writeSyncedFile(pool.backend.resolveImpPaths('a').disk, 'changed after');

    await pool.backend.createImpDisk('b', { kind: 'artifact', key: 'tpl-1' });
    await pool.backend.createImpDisk('c', { kind: 'artifact', key: 'tpl-1' });
    await pool.backend.removeImpDisk('a', [{ id: 'cp-one', key: 'a/cp-one', isPinned: false }]);
    await pool.backend.waitForReclaim();
    await pool.backend.removeArtifact('tpl-1');
    await pool.backend.waitForReclaim();

    expect(readFileSync(pool.backend.resolveImpPaths('b').disk, 'utf8')).toBe('golden');
    expect(readFileSync(pool.backend.resolveImpPaths('c').disk, 'utf8')).toBe('golden');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it frees an image behind two templates, one of them used, and keeps the disk of each',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a', 'b', 'c', 'd', 'e']),
      checkpointIds: new Set(),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });
    await pool.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:real' });

    writeSyncedFile(pool.backend.resolveImpPaths('a').disk, 'disk of a');
    writeSyncedFile(pool.backend.resolveImpPaths('b').disk, 'disk of b');

    await pool.backend.captureArtifactDisk('tpl-a', 'a');
    await pool.backend.captureArtifactDisk('tpl-b', 'b');
    await pool.backend.createImpDisk('c', { kind: 'artifact', key: 'tpl-b' });
    await pool.backend.removeImpDisk('a', []);
    await pool.backend.removeImpDisk('b', []);
    await pool.backend.waitForReclaim();
    await pool.backend.removeArtifact('sha256:real');
    await pool.backend.waitForReclaim();
    await pool.backend.createImpDisk('d', { kind: 'artifact', key: 'tpl-a' });
    await pool.backend.createImpDisk('e', { kind: 'artifact', key: 'tpl-b' });

    const retired = await runChecked(
      ['zfs', 'list', '-H', '-r', '-d', '1', '-o', 'name', `${pool.root}/retired`],
      {},
      runCommand,
    );

    expect({
      retired: retired.trim().split('\n'),
      disks: ['c', 'd', 'e'].map((imp) =>
        readFileSync(pool.backend.resolveImpPaths(imp).disk, 'utf8'),
      ),
    }).toStrictEqual({
      retired: [`${pool.root}/retired`],
      disks: ['disk of b', 'disk of a', 'disk of b'],
    });
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it reclaims a template, its source and its imps once all of them go',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a', 'b', 'c']),
      checkpointIds: new Set(['cp-one']),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });

    await seedLegacyZfsCheckpoint(pool.host, 'a', 'cp-one');

    await pool.backend.captureArtifactDisk('tpl-1', 'a');
    await pool.backend.createImpDisk('b', { kind: 'artifact', key: 'tpl-1' });
    await pool.backend.createImpDisk('c', { kind: 'artifact', key: 'tpl-1' });
    await pool.backend.removeImpDisk('a', [{ id: 'cp-one', key: 'a/cp-one', isPinned: false }]);
    await pool.backend.waitForReclaim();
    await pool.backend.removeArtifact('tpl-1');
    await pool.backend.waitForReclaim();
    await pool.backend.removeImpDisk('b', []);
    await pool.backend.removeImpDisk('c', []);
    await pool.backend.waitForReclaim();

    const left = await runChecked(
      ['zfs', 'list', '-H', '-r', '-t', 'all', '-o', 'name', pool.root],
      {},
      runCommand,
    );

    expect(left.trim().split('\n')).toIncludeSameMembers([
      pool.root,
      `${pool.root}/artifacts`,
      `${pool.root}/disks`,
      `${pool.root}/images`,
      `${pool.root}/images/real`,
      `${pool.root}/images/real@base`,
      `${pool.root}/mem`,
      `${pool.root}/reserve`,
      `${pool.root}/retired`,
      `${pool.root}/staging`,
    ]);
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it finishes at the next start a restore that a crash cut short',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a']),
      checkpointIds: new Set(['cp-one']),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });

    writeSyncedFile(pool.backend.resolveImpPaths('a').disk, 'one');

    await seedLegacyZfsCheckpoint(pool.host, 'a', 'cp-one');

    writeFileSync(pool.backend.resolveImpPaths('a').disk, 'two');

    await runChecked(
      ['zfs', 'clone', `${pool.root}/disks/a@cp-one`, `${pool.root}/staging/restore-a`],
      {},
      runCommand,
    );

    await runChecked(['umount', join(pool.dataDir, 'imps', 'a', 'disk')], {}, runCommand);

    await runChecked(
      ['zfs', 'rename', `${pool.root}/disks/a`, `${pool.root}/retired/legacy`],
      {},
      runCommand,
    );

    // A container restart drops every mount but the root.
    await runChecked(['umount', join(pool.dataDir, 'mem')], {}, runCommand);
    await runChecked(['umount', join(pool.dataDir, 'images', 'real')], {}, runCommand);

    await pool.backend.waitForReclaim();

    const restarted = pool.startBackend();

    await restarted.start({
      impIds: new Set(['a']),
      checkpointIds: new Set(['cp-one']),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    expect(readFileSync(restarted.resolveImpPaths('a').disk, 'utf8')).toBe('one');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it reads a used and an available byte count of the pool',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    const usage = await pool.backend.readUsage();

    expect(usage.usedBytes).toBePositive();
    expect(usage.availableBytes).toBePositive();
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it gets zfs list rows in the format the stand-in gives',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    const listed = await runChecked(
      [
        'zfs',
        'list',
        '-Hp',
        '-r',
        '-t',
        'filesystem,snapshot',
        '-s',
        'createtxg',
        '-o',
        'name,type,origin,defer_destroy,guid',
        `${pool.root}/images/real@base`,
      ],
      {},
      runCommand,
    );

    expect(listed.replace(pool.root, 'tank/imp')).toMatch(
      /^tank\/imp\/images\/real@base\tsnapshot\t-\toff\t\d+\n$/v,
    );
  },
);

// restic skips a file whose inode, mtime, ctime and size match its last run, and each run's tree
// is a new clone.
test.skipIf(readZfsTestPool() === null)(
  'it keeps the metadata of a backup tree file from run to run',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a']),
      checkpointIds: new Set(),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });

    writeFileSync(pool.backend.resolveImpPaths('a').disk, 'one');

    await pool.backend.captureArtifactDisk('bk-r1-a', 'a');

    const firstTree = await pool.backend.openBackupTree({
      imps: [{ impId: 'a', key: 'bk-r1-a', checkpoints: [] }],
      images: [{ digest: 'sha256:real', key: 'sha256:real' }],
    });

    ctx.stack.defer(() => firstTree.close());

    const treeDisk = join(pool.dataDir, 'backup', 'tree', 'imps', 'a', 'disk', 'rootfs.ext4');
    const first = statSync(treeDisk, { bigint: true });

    await firstTree.close();

    const secondTree = await pool.backend.openBackupTree({
      imps: [{ impId: 'a', key: 'bk-r1-a', checkpoints: [] }],
      images: [{ digest: 'sha256:real', key: 'sha256:real' }],
    });

    ctx.stack.defer(() => secondTree.close());

    const second = statSync(treeDisk, { bigint: true });

    expect(second.ino).toBe(first.ino);
    expect(second.mtimeNs).toBe(first.mtimeNs);
    expect(second.ctimeNs).toBe(first.ctimeNs);
  },
);

// restic reads the tree, so a write there would change what its next run compares.
test.skipIf(readZfsTestPool() === null)(
  'it mounts a backup tree file read-only with the bytes of the disk copy',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a']),
      checkpointIds: new Set(),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });

    writeFileSync(pool.backend.resolveImpPaths('a').disk, 'one');

    await pool.backend.captureArtifactDisk('bk-r1-a', 'a');

    const tree = await pool.backend.openBackupTree({
      imps: [{ impId: 'a', key: 'bk-r1-a', checkpoints: [] }],
      images: [{ digest: 'sha256:real', key: 'sha256:real' }],
    });

    ctx.stack.defer(() => tree.close());

    const treeDisk = join(pool.dataDir, 'backup', 'tree', 'imps', 'a', 'disk', 'rootfs.ext4');

    const touched = await runCommand(['touch', treeDisk]);

    expect(touched.exitCode).not.toBe(0);
    expect(readFileSync(treeDisk, 'utf8')).toBe('one');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it gives a backup tree file a new mtime once the disk changes',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a']),
      checkpointIds: new Set(),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });

    writeFileSync(pool.backend.resolveImpPaths('a').disk, 'one');

    await pool.backend.captureArtifactDisk('bk-r1-a', 'a');

    const firstTree = await pool.backend.openBackupTree({
      imps: [{ impId: 'a', key: 'bk-r1-a', checkpoints: [] }],
      images: [{ digest: 'sha256:real', key: 'sha256:real' }],
    });

    ctx.stack.defer(() => firstTree.close());

    const treeDisk = join(pool.dataDir, 'backup', 'tree', 'imps', 'a', 'disk', 'rootfs.ext4');
    const first = statSync(treeDisk, { bigint: true });

    await firstTree.close();

    writeFileSync(pool.backend.resolveImpPaths('a').disk, 'two');

    await pool.backend.captureArtifactDisk('bk-r2-a', 'a');

    const secondTree = await pool.backend.openBackupTree({
      imps: [{ impId: 'a', key: 'bk-r2-a', checkpoints: [] }],
      images: [{ digest: 'sha256:real', key: 'sha256:real' }],
    });

    ctx.stack.defer(() => secondTree.close());

    expect(readFileSync(treeDisk, 'utf8')).toBe('two');
    expect(statSync(treeDisk, { bigint: true }).mtimeNs).not.toBe(first.mtimeNs);
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it retries a backup mount held open during close and leaves no projection after the next run',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a']),
      checkpointIds: new Set(),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });
    await pool.backend.captureArtifactDisk('bk-r1-a', 'a');

    const firstTree = await pool.backend.openBackupTree({
      imps: [{ impId: 'a', key: 'bk-r1-a', checkpoints: [] }],
      images: [{ digest: 'sha256:real', key: 'sha256:real' }],
    });

    ctx.stack.defer(() => firstTree.close());

    const mounted = join(pool.dataDir, 'backup', 'tree', 'imps', 'a', 'disk', 'rootfs.ext4');
    const held = openSync(mounted, 'r');

    try {
      await expect(firstTree.close()).rejects.toThrow(/busy/u);
    } finally {
      closeSync(held);
    }

    await pool.backend.captureArtifactDisk('bk-r2-a', 'a');

    const secondTree = await pool.backend.openBackupTree({
      imps: [{ impId: 'a', key: 'bk-r2-a', checkpoints: [] }],
      images: [{ digest: 'sha256:real', key: 'sha256:real' }],
    });

    ctx.stack.defer(() => secondTree.close());

    await secondTree.close();
    await pool.backend.removeArtifact('bk-r1-a');
    await pool.backend.removeArtifact('bk-r2-a');
    await pool.backend.waitForReclaim();

    const left = await runChecked(
      ['zfs', 'list', '-H', '-t', 'all', '-o', 'name', '-r', pool.root],
      {},
      runCommand,
    );

    expect(left).not.toInclude('/artifacts/bk-');
    expect(left).not.toInclude('/staging/bk');

    const mount = await runCommand(['findmnt', '--mountpoint', dirname(mounted)]);

    expect(mount.exitCode).toBe(1);
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it keeps the copy of an imp destroyed while restic reads it',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['b']),
      checkpointIds: new Set(['cp-one']),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:real' });

    await seedLegacyZfsCheckpoint(pool.host, 'b', 'cp-one');

    await pool.backend.captureArtifactDisk('bk-r1-b', 'b');

    const tree = await pool.backend.openBackupTree({
      imps: [{ impId: 'b', key: 'bk-r1-b', checkpoints: [{ id: 'cp-one', key: 'b/cp-one' }] }],
      images: [{ digest: 'sha256:real', key: 'sha256:real' }],
    });

    ctx.stack.defer(() => tree.close());

    await pool.backend.removeImpDisk('b', [{ id: 'cp-one', key: 'b/cp-one', isPinned: false }]);
    await pool.backend.waitForReclaim();

    expect(
      readFileSync(
        join(pool.dataDir, 'backup', 'tree', 'imps', 'b', 'disk', 'rootfs.ext4'),
        'utf8',
      ),
    ).toBe('image');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it reclaims an imp destroyed while restic reads it once the tree closes',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['b']),
      checkpointIds: new Set(['cp-one']),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('b', { kind: 'artifact', key: 'sha256:real' });

    await seedLegacyZfsCheckpoint(pool.host, 'b', 'cp-one');

    await pool.backend.captureArtifactDisk('bk-r1-b', 'b');

    const tree = await pool.backend.openBackupTree({
      imps: [{ impId: 'b', key: 'bk-r1-b', checkpoints: [{ id: 'cp-one', key: 'b/cp-one' }] }],
      images: [{ digest: 'sha256:real', key: 'sha256:real' }],
    });

    ctx.stack.defer(() => tree.close());

    await pool.backend.removeImpDisk('b', [{ id: 'cp-one', key: 'b/cp-one', isPinned: false }]);
    await pool.backend.waitForReclaim();
    await tree.close();
    await pool.backend.removeArtifact('bk-r1-b');
    await pool.backend.waitForReclaim();

    const left = await runChecked(
      ['zfs', 'list', '-H', '-t', 'all', '-o', 'name', '-r', pool.root],
      {},
      runCommand,
    );

    expect(left).not.toInclude('/retired/');
    expect(left).not.toInclude('/staging/');
    expect(left).not.toInclude('@bk-');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it keeps a fork of a destroyed imp, an open backup tree, a staged restore and a build through a GC',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a', 'b', 'c']),
      checkpointIds: new Set(['cp-one', 'cp-two']),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });

    writeSyncedFile(pool.backend.resolveImpPaths('a').disk, 'from a');

    await seedLegacyZfsCheckpoint(pool.host, 'a', 'cp-one');

    await pool.backend.createImpDisk('b', { kind: 'artifact', key: 'a/cp-one' });
    await pool.backend.removeImpDisk('a', [{ id: 'cp-one', key: 'a/cp-one', isPinned: false }]);
    await pool.backend.captureArtifactDisk('bk-r1-b', 'b');

    const tree = await pool.backend.openBackupTree({
      imps: [{ impId: 'b', key: 'bk-r1-b', checkpoints: [] }],
      images: [{ digest: 'sha256:real', key: 'sha256:real' }],
    });

    ctx.stack.defer(() => tree.close());

    await pool.backend.createImpDisk('c', { kind: 'artifact', key: 'sha256:real' });

    await seedLegacyZfsCheckpoint(pool.host, 'c', 'cp-two');

    await runChecked(
      ['zfs', 'clone', `${pool.root}/disks/c@cp-two`, `${pool.root}/staging/restore-c`],
      {},
      runCommand,
    );

    const swept: { dropped: readonly { kind: string; id: string }[] } = { dropped: [] };

    await seedLegacyZfsImage(pool.host, 'sha256:building', async (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'new image');

      const result = await pool.backend.dropUnnamed(
        () =>
          Promise.resolve({
            impIds: new Set(['b', 'c']),
            checkpointIds: new Set(['cp-two']),
            imageDigests: new Set(['sha256:real']),
            artifactKeys: new Set(),
            openOperationIds: new Set(),
            templateKeys: new Set(),
          }),
        { isDryRun: false, isOrphans: false },
      );

      swept.dropped = result.dropped;
    });

    const datasets = await runChecked(
      ['zfs', 'list', '-H', '-o', 'name', '-r', pool.root],
      {},
      runCommand,
    );

    expect(swept.dropped.map((dropped) => dropped.id)).toSatisfyAll(
      (id: string) => !['b', 'c', 'cp-two'].includes(id) && !/staging|building/u.test(id),
    );

    expect(readFileSync(pool.backend.resolveImpPaths('b').disk, 'utf8')).toBe('from a');

    expect(
      readFileSync(
        join(pool.dataDir, 'backup', 'tree', 'imps', 'b', 'disk', 'rootfs.ext4'),
        'utf8',
      ),
    ).toBe('from a');

    expect(datasets).toInclude(`${pool.root}/staging/restore-c\n`);
    expect(datasets).toInclude(`${pool.root}/images/building\n`);

    expect(readFileSync(join(pool.dataDir, 'images', 'building', 'rootfs.ext4'), 'utf8')).toBe(
      'new image',
    );
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it keeps every dataset at a start after a lost database',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a', 'b']),
      checkpointIds: new Set(['cp-one']),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });

    writeSyncedFile(pool.backend.resolveImpPaths('a').disk, 'from a');

    await seedLegacyZfsCheckpoint(pool.host, 'a', 'cp-one');

    await pool.backend.createImpDisk('b', { kind: 'artifact', key: 'a/cp-one' });

    ctx.logs.splice(0);

    const restarted = pool.startBackend();

    await restarted.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    const names = await runChecked(
      ['zfs', 'list', '-H', '-o', 'name', '-t', 'all', '-r', pool.root],
      {},
      runCommand,
    );

    expect(ctx.logs.filter((line) => line.includes('kept orphan'))).toHaveLength(3);

    expect(
      names.split('\n').filter((name) => /\/(?:disks|images|retired)\//u.test(name)),
    ).toIncludeSameMembers([
      `${pool.root}/disks/a`,
      `${pool.root}/disks/a@cp-one`,
      `${pool.root}/disks/b`,
      `${pool.root}/images/real`,
      `${pool.root}/images/real@base`,
    ]);

    expect(readFileSync(restarted.resolveImpPaths('a').disk, 'utf8')).toBe('from a');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it retires every orphan of a lost database for the reclaim to free',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(['a', 'b']),
      checkpointIds: new Set(['cp-one']),
      imageDigests: new Set(['sha256:real']),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    await seedLegacyZfsImage(pool.host, 'sha256:real', (directory) => {
      writeFileSync(join(directory, 'rootfs.ext4'), 'image');

      return Promise.resolve();
    });

    await pool.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:real' });

    await seedLegacyZfsCheckpoint(pool.host, 'a', 'cp-one');

    await pool.backend.createImpDisk('b', { kind: 'artifact', key: 'a/cp-one' });

    const restarted = pool.startBackend();

    await restarted.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    const retired = await restarted.dropUnnamed(
      () =>
        Promise.resolve({
          impIds: new Set(),
          checkpointIds: new Set(),
          imageDigests: new Set(),
          artifactKeys: new Set(),
          openOperationIds: new Set(),
          templateKeys: new Set(),
        }),
      { isDryRun: false, isOrphans: true },
    );

    await restarted.waitForReclaim();

    const names = await runChecked(
      ['zfs', 'list', '-H', '-o', 'name', '-t', 'all', '-r', pool.root],
      {},
      runCommand,
    );

    expect(retired.dropped).toIncludeSameMembers([
      { kind: 'checkpoint', id: 'cp-one' },
      { kind: 'image', id: 'real' },
      { kind: 'imp', id: 'a' },
      { kind: 'imp', id: 'b' },
    ]);

    expect(names.split('\n')).toSatisfyAll(
      (name: string) => !/\/(?:disks|images|retired)\//u.test(name),
    );
  },
);

// The ZFS txg that commits a tree can also shrink blocks outside its dataset, such as the pool's
// metadata, so the pool's `available` is no exact measure of the dataset.
test.skipIf(readZfsTestPool() === null)(
  'it shows a tree no more blocks than its dataset has taken',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    await pool.backend.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    const tree = join(pool.dataDir, 'build-tree');

    mkdirSync(tree);

    const before = await pool.backend.readUsage();

    const fd = openSync(join(tree, 'layer.bin'), 'w');

    // An open file keeps the dataset busy, so it closes before the unmount.
    ctx.stack.defer(() => {
      closeSync(fd);
    });

    // With no sync between writes, each sample can fall inside an open ZFS txg.
    const margins: number[] = [];

    for (let chunk = 0; chunk < 16; chunk += 1) {
      writeSync(fd, randomBytes(16 * 1024 ** 2));

      const treeBytes = await countTreeBytes(tree);
      const usage = await pool.backend.readUsage();

      margins.push(usage.usedBytes - before.usedBytes - treeBytes);
    }

    expect(margins).toSatisfyAll((margin: number) => margin >= 0);
  },
);

test('#dropUnnamed keeps the datasets of work that starts after its list, when it takes orphans', async () => {
  const ctx = setupTest();

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set<string>(),
    templateKeys: new Set<string>(),
  };

  await ctx.backend.start(live);
  await ctx.backend.createImpDisk('lost', { kind: 'empty' });

  const swept = await ctx.backend.dropUnnamed(
    async () => {
      await ctx.backend.writeArtifactTree('new-late', () => Promise.resolve());
      await ctx.backend.createImpDisk('late', { kind: 'empty' });

      return live;
    },
    { isDryRun: false, isOrphans: true },
  );

  await ctx.backend.waitForReclaim();

  expect(swept).toStrictEqual({ dropped: [{ kind: 'imp', id: 'lost' }], kept: [] });

  expect(
    ctx.fake.listDatasets().filter((name) => /^tank\/imp\/\w+\//u.test(name)),
  ).toIncludeSameMembers(['tank/imp/disks/late', 'tank/imp/artifacts/new-late']);
});

test('#dropUnnamed keeps datasets made after its list under names it listed, when it takes orphans', async () => {
  const ctx = setupTest();

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set<string>(),
    templateKeys: new Set<string>(),
  };

  await ctx.backend.start(live);
  await ctx.backend.createImpDisk('again', { kind: 'empty' });
  await ctx.backend.writeArtifactTree('files', () => Promise.resolve());

  const swept = await ctx.backend.dropUnnamed(
    async () => {
      await ctx.backend.removeImpDisk('again', []);
      await ctx.backend.createImpDisk('again', { kind: 'empty' });
      await ctx.backend.removeArtifact('files');
      await ctx.backend.writeArtifactTree('files', () => Promise.resolve());

      return live;
    },
    { isDryRun: false, isOrphans: true },
  );

  await ctx.backend.waitForReclaim();

  expect(swept).toStrictEqual({ dropped: [], kept: [] });

  expect(
    ctx.fake.listDatasets().filter((name) => /^tank\/imp\/\w+\//u.test(name)),
  ).toIncludeSameMembers(['tank/imp/disks/again', 'tank/imp/artifacts/files']);

  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'again', 'disk'))).toBe(
    'tank/imp/disks/again',
  );
});

test('#dropUnnamed removes a folder before its next ZFS command, so no work can start to use it', async () => {
  const ctx = setupTest();
  const folder = join(ctx.dataDir, 'imps', 'lost');
  const seen: boolean[] = [];

  const backend = ctx.startBackend((argv, settings) => {
    seen.push(existsSync(folder));

    return ctx.fake.run(argv, settings);
  });

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set<string>(),
    templateKeys: new Set<string>(),
  };

  await backend.start(live);
  await backend.createImpDisk('a', { kind: 'empty' });

  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'vm.json'), '{}');

  await backend.dropUnnamed(
    () => {
      seen.length = 0;

      return Promise.resolve(live);
    },
    { isDryRun: false, isOrphans: true },
  );

  await backend.waitForReclaim();

  expect(seen).not.toBeEmpty();
  expect(seen).toSatisfyAll((isThere: boolean) => !isThere);
});

test('#dropUnnamed keeps what it listed once other work starts to use it, when it takes orphans', async () => {
  const ctx = setupTest();
  const late: Promise<void>[] = [];

  const backend = ctx.startBackend((argv, settings) => {
    if (argv[1] === 'rename' && argv[2] === 'tank/imp/disks/a') {
      late.push(
        backend.createImpDisk('b', { kind: 'artifact', key: 'image' }),
        backend.renameArtifact('new-files', 'files'),
      );
    }

    return ctx.fake.run(argv, settings);
  });

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set(['image']),
    openOperationIds: new Set<string>(),
    templateKeys: new Set<string>(),
  };

  await backend.start(live);

  await backend.writeArtifactTree('image', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'disk');

    return Promise.resolve();
  });

  await backend.createImpDisk('a', { kind: 'empty' });
  await backend.createImpDisk('b', { kind: 'artifact', key: 'image' });
  await backend.writeArtifactTree('files', () => Promise.resolve());

  const swept = await backend.dropUnnamed(() => Promise.resolve(live), {
    isDryRun: false,
    isOrphans: true,
  });

  await Promise.all(late);
  await backend.waitForReclaim();

  expect(swept).toStrictEqual({ dropped: [{ kind: 'imp', id: 'a' }], kept: [] });

  expect(
    ctx.fake.listDatasets().filter((name) => /^tank\/imp\/\w+\//u.test(name)),
  ).toIncludeSameMembers([
    'tank/imp/disks/b',
    'tank/imp/artifacts/files',
    'tank/imp/artifacts/image',
  ]);

  expect(ctx.fake.readMountedAt(join(ctx.dataDir, 'imps', 'b', 'disk'))).toBe('tank/imp/disks/b');
});

test('#dropUnnamed lets other work use ZFS between two removals', async () => {
  const ctx = setupTest();
  const late: Promise<void>[] = [];

  const backend = ctx.startBackend((argv, settings) => {
    if (argv[1] === 'rename' && argv[2] === 'tank/imp/disks/a') {
      late.push(backend.createImpDisk('late', { kind: 'empty' }));
    }

    return ctx.fake.run(argv, settings);
  });

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set<string>(),
    templateKeys: new Set<string>(),
  };

  await backend.start(live);
  await backend.createImpDisk('a', { kind: 'empty' });
  await backend.createImpDisk('b', { kind: 'empty' });

  const before = ctx.fake.commands.length;

  await backend.dropUnnamed(() => Promise.resolve(live), { isDryRun: false, isOrphans: true });
  await Promise.all(late);
  await backend.waitForReclaim();

  const steps = ctx.fake.commands
    .slice(before)
    .map((command) => /^zfs (?:create|rename) .*?tank\/imp\/disks\/\w+/u.exec(command)?.[0])
    .filter((command) => command !== undefined);

  expect(steps).toStrictEqual([
    'zfs rename tank/imp/disks/a',
    'zfs create tank/imp/disks/late',
    'zfs rename tank/imp/disks/b',
  ]);
});

test('#dropUnnamed keeps the snapshot of a capture that has not cloned it yet', async () => {
  const ctx = setupTest();
  const cloning = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const backend = ctx.startBackend(async (argv, settings) => {
    if (argv[1] === 'clone') {
      cloning.resolve();

      await release.promise;
    }

    return ctx.fake.run(argv, settings);
  });

  const live = {
    impIds: new Set(['a']),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set(['cp-1']),
    openOperationIds: new Set<string>(),
    templateKeys: new Set<string>(),
  };

  await backend.start(live);
  await backend.createImpDisk('a', { kind: 'empty' });

  const capturing = backend.captureArtifactDisk('cp-1', 'a');

  await cloning.promise;

  const swept = await backend.dropUnnamed(() => Promise.resolve(live), {
    isDryRun: false,
    isOrphans: true,
  });

  release.resolve();

  await capturing;

  expect(swept).toStrictEqual({ dropped: [], kept: [] });
  expect(ctx.fake.listDatasets()).toContain('tank/imp/artifacts/cp-1');
});

test('#dropUnnamed removes the staging dataset of an operation that ended and keeps a running one', async () => {
  const ctx = setupTest();
  const deadOperation = '01a23d77-ae04-73ab-9ed9-a7fc5be64ef8';
  const runningOperation = '01a23d77-ae04-73ab-9ed9-a7fc5be64ef9';

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  for (const key of [
    `new-${deadOperation}`,
    `new-${runningOperation}`,
    `fetch-${deadOperation}-img-1`,
  ]) {
    await ctx.backend.writeArtifactTree(key, () => Promise.resolve());
  }

  const swept = await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set([runningOperation]),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: false },
  );

  await ctx.backend.waitForReclaim();

  expect(swept).toStrictEqual({
    dropped: [
      { kind: 'artifact', id: `new-${deadOperation}` },
      { kind: 'artifact', id: `fetch-${deadOperation}-img-1` },
    ],
    kept: [],
  });

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/artifacts/')),
  ).toStrictEqual([`tank/imp/artifacts/new-${runningOperation}`]);
});

test('#dropUnnamed with orphans removes the stream staging of a fetch that ended and keeps a running one', async () => {
  const ctx = setupTest();
  const deadOperation = '01a23d77-ae04-73ab-9ed9-a7fc5be64ef8';
  const runningOperation = '01a23d77-ae04-73ab-9ed9-a7fc5be64ef9';

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const streams = ctx.backend.streams;

  invariant(streams !== undefined, 'a zfs backend receives streams');

  for (const operationId of [deadOperation, runningOperation]) {
    const document = JSON.stringify({
      guid: `g-${operationId}`,
      baseGuid: null,
      files: { 'rootfs.ext4': 'ZGlzaw==' },
    });

    await streams.receive(
      {
        stageKey: `fetch-${operationId}-`,
        artifactId: 'md-1',
        quotaBytes: 64 * 1024 * 1024,
        diskBytes: 4,
      },
      new Blob([buildMockSendBegin(), document]).stream(),
    );
  }

  const swept = await ctx.backend.dropUnnamed(
    () =>
      Promise.resolve({
        impIds: new Set(),
        checkpointIds: new Set(),
        imageDigests: new Set(),
        artifactKeys: new Set(),
        openOperationIds: new Set([runningOperation]),
        templateKeys: new Set(),
      }),
    { isDryRun: false, isOrphans: true },
  );

  await ctx.backend.waitForReclaim();

  expect(swept).toStrictEqual({
    dropped: [{ kind: 'artifact', id: `fetch-${deadOperation}-` }],
    kept: [],
  });

  expect(ctx.fake.listDatasets().filter((name) => name.includes('fetch-'))).toStrictEqual([
    `tank/imp/artifacts/fetch-${runningOperation}-`,
    `tank/imp/artifacts/fetch-${runningOperation}-/md-1`,
  ]);
});

test('#streams receives the same disk bytes and length as a block copy at the wire limit', async () => {
  const ctx = setupTest();

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set<string>(),
    templateKeys: new Set<string>(),
  };

  await ctx.backend.start(live);
  await ctx.peer.backend.start(live);

  const disk = Buffer.alloc(32 * 1024 + 1);

  disk.write('before', 16 * 1024 - 6);
  disk.write('after', 16 * 1024);

  await ctx.backend.writeArtifactTree('source', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), disk);

    return Promise.resolve();
  });

  const source = await ctx.backend.openPart('source', 'disk');

  await ctx.peer.backend.writeArtifactTree('blocks', (directory) =>
    writeDiskPart(source, directory),
  );

  const sender = ctx.backend.streams;
  const receiver = ctx.peer.backend.streams;

  invariant(sender && receiver);

  const send = await sender.openSend('source');

  const wire = await new Response(send.stdout).bytes();

  await send.done;

  const stageKey = `fetch-${ctx.work}-`;

  const body = new Blob([wire]).stream();

  await receiver.receive(
    { stageKey, artifactId: 'native', quotaBytes: wire.byteLength, diskBytes: disk.byteLength },
    body,
  );

  await receiver.commit(stageKey, 'native');

  const blockPath = await ctx.peer.backend.openPart('blocks', 'disk');
  const nativePath = await ctx.peer.backend.openPart('native', 'disk');

  expect({
    blocks: readFileSync(blockPath),
    native: readFileSync(nativePath),
    locked: body.locked,
  }).toStrictEqual({ blocks: disk, native: disk, locked: false });
});

test.each([
  { name: 'in its first chunk', splitAt: [], startsReceive: false },
  { name: 'after its end record', splitAt: [100, 312, -1], startsReceive: true },
])('#streams.receive drops an oversized stream $name without leaving a stage', async (row) => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const streams = ctx.backend.streams;

  invariant(streams);

  const datasets = ctx.fake.listDatasets();
  const begin = buildMockSendBegin();
  const document = Buffer.from('{"guid":"one","baseGuid":null,"files":{"rootfs.ext4":"ZGlzaw=="}}');
  const wire = Buffer.concat([begin, document]);
  const payload = Buffer.concat([wire, Uint8Array.of(0)]);

  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      let offset = 0;

      for (const end of [...row.splitAt, payload.length]) {
        controller.enqueue(payload.subarray(offset, end));

        offset = end;
      }

      controller.close();
    },
  });

  await expect(
    streams.receive(
      {
        stageKey: 'stage',
        artifactId: 'disk',
        quotaBytes: wire.byteLength,
        diskBytes: 4,
      },
      body,
    ),
  ).rejects.toThrow(/over the .*byte limit/v);

  await ctx.backend.waitForReclaim();

  expect({
    datasets: ctx.fake.listDatasets(),
    snapshots: ctx.fake.listSnapshots(),
    createdStage: ctx.fake.commands.some(
      (command) => command.startsWith('zfs create ') && command.endsWith('/artifacts/stage'),
    ),
    startedReceive: ctx.fake.commands.some((command) => command.startsWith('zfs recv ')),
    locked: body.locked,
  }).toStrictEqual({
    datasets,
    snapshots: [],
    createdStage: row.startsReceive,
    startedReceive: row.startsReceive,
    locked: false,
  });
});

test.each([
  { name: 'in one chunk', splitAt: [] },
  { name: 'in separate chunks', splitAt: [312] },
])(
  '#streams.receive clears an earlier stage when a retry sends a header and extra byte $name',
  async (row) => {
    const ctx = setupTest();

    await ctx.backend.start({
      impIds: new Set(),
      checkpointIds: new Set(),
      imageDigests: new Set(),
      artifactKeys: new Set(),
      openOperationIds: new Set(),
      templateKeys: new Set(),
    });

    const streams = ctx.backend.streams;

    invariant(streams);

    const datasets = ctx.fake.listDatasets();
    const snapshots = ctx.fake.listSnapshots();
    const begin = buildMockSendBegin();
    const document = '{"guid":"one","baseGuid":null,"files":{"rootfs.ext4":"ZGlzaw=="}}';
    const stage = { stageKey: 'stage', artifactId: 'disk', diskBytes: 4 };

    await streams.receive({ ...stage, quotaBytes: 4096 }, new Blob([begin, document]).stream());

    const payload = Buffer.concat([begin, Uint8Array.of(0)]);

    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let offset = 0;

        for (const end of [...row.splitAt, payload.byteLength]) {
          controller.enqueue(payload.subarray(offset, end));

          offset = end;
        }

        controller.close();
      },
    });

    await expect(streams.receive({ ...stage, quotaBytes: begin.byteLength }, body)).rejects.toThrow(
      'over the 312-byte limit',
    );

    await ctx.backend.waitForReclaim();

    expect({
      datasets: ctx.fake.listDatasets(),
      snapshots: ctx.fake.listSnapshots(),
      locked: body.locked,
    }).toStrictEqual({ datasets, snapshots, locked: false });
  },
);

test('#streams.receive takes the whole disk again when impd restarts after the first receive', async () => {
  const ctx = setupTest();

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set<string>([ctx.work]),
    templateKeys: new Set<string>(),
  };

  await ctx.backend.start(live);
  await ctx.peer.backend.start(live);

  await ctx.peer.backend.writeArtifactTree('before', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'fern');

    return Promise.resolve();
  });

  await ctx.peer.backend.writeArtifactTree('after', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'moss');

    return Promise.resolve();
  });

  const sender = ctx.peer.backend.streams;
  const first = ctx.backend.streams;

  invariant(sender && first);

  const sendBefore = await sender.openSend('before');

  const wireBefore = await new Response(sendBefore.stdout).bytes();

  await sendBefore.done;

  const sendAfter = await sender.openSend('after');

  const wireAfter = await new Response(sendAfter.stdout).bytes();

  await sendAfter.done;

  const stageKey = `fetch-${ctx.work}-`;
  const request = { stageKey, artifactId: 'disk', quotaBytes: 4096, diskBytes: 4 };

  await first.receive(request, new Blob([wireBefore]).stream());

  ctx.fake.restart(false);

  const restarted = ctx.startBackend();

  await restarted.start(live);

  const second = restarted.streams;

  invariant(second);

  await second.receive(request, new Blob([wireAfter]).stream());
  await second.commit(stageKey, 'disk');

  const path = await restarted.openPart('disk', 'disk');

  expect(readFileSync(path, 'utf8')).toBe('moss');
});

test('#streams.receive rejects an overrun and reclaims its stage while cancelling the input is pending', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const streams = ctx.backend.streams;

  invariant(streams);

  const datasets = ctx.fake.listDatasets();
  const snapshots = ctx.fake.listSnapshots();
  const begin = buildMockSendBegin();
  const document = Buffer.from('{"guid":"one","baseGuid":null,"files":{"rootfs.ext4":"ZGlzaw=="}}');
  const cancellation = Promise.withResolvers<void>();
  const reasons: unknown[] = [];

  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(begin);
      controller.enqueue(document);
      controller.enqueue(Uint8Array.of(0));
    },
    cancel: (reason: unknown) => {
      reasons.push(reason);

      return cancellation.promise;
    },
  });

  const received = toSettledResult(
    streams.receive(
      {
        stageKey: 'stage',
        artifactId: 'disk',
        quotaBytes: begin.byteLength + document.byteLength,
        diskBytes: 4,
      },
      body,
    ),
  );

  ctx.stack.defer(async () => {
    cancellation.resolve();

    await received;
  });

  const outcome = await waitFor(() => received, {
    timeoutMs: 1000,
    label: 'receive to reject before the input cancellation settles',
  });

  await ctx.backend.waitForReclaim();

  expect({
    outcome,
    reasons,
    datasets: ctx.fake.listDatasets(),
    snapshots: ctx.fake.listSnapshots(),
    locked: body.locked,
  }).toStrictEqual({
    outcome: {
      status: 'rejected',
      reason: expect.objectContaining({ message: expect.stringMatching(/over the .*byte limit/v) }),
    },
    reasons: [expect.any(Error)],
    datasets,
    snapshots,
    locked: false,
  });
});

test('#streams.receive removes the stage and inspection mount when the disk length differs', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const streams = ctx.backend.streams;

  invariant(streams);

  const datasets = ctx.fake.listDatasets();

  const body = new Blob([
    buildMockSendBegin(),
    '{"guid":"one","baseGuid":null,"files":{"rootfs.ext4":"ZGlzaw=="}}',
  ]).stream();

  await expect(
    streams.receive(
      { stageKey: 'stage', artifactId: 'disk', quotaBytes: 4096, diskBytes: 5 },
      body,
    ),
  ).rejects.toThrow('rootfs.ext4 is 4 bytes long');

  await ctx.backend.waitForReclaim();

  expect({
    datasets: ctx.fake.listDatasets(),
    snapshots: ctx.fake.listSnapshots(),
    checkDir: existsSync(join(ctx.dataDir, 'staging', 'check-stage')),
    locked: body.locked,
  }).toStrictEqual({ datasets, snapshots: [], checkDir: false, locked: false });
});

test('#streams.receive cancels the stream it was given when its staging dataset cannot be made', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const streams = ctx.backend.streams;

  invariant(streams !== undefined, 'a zfs backend receives streams');

  const cancelled: string[] = [];
  const begin = buildMockSendBegin();

  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(begin);
    },
    cancel: () => {
      cancelled.push('cancelled');
    },
  });

  ctx.fake.failOnce((command) => command.startsWith('zfs create'));

  const operationId = '01a23d77-ae04-73ab-9ed9-a7fc5be64ef8';

  const received = streams.receive(
    {
      stageKey: `fetch-${operationId}-`,
      artifactId: 'md-1',
      quotaBytes: 64 * 1024 * 1024,
      diskBytes: 4,
    },
    body,
  );

  await expect(received).rejects.toThrow(/zfs create/v);

  expect(cancelled).toStrictEqual(['cancelled']);
});

test('#streams.receive cancels the stream it was given at once when zfs recv fails while a read of it is pending', async () => {
  const ctx = setupTest();

  const backend = createZfsBackend({
    dataDir: ctx.dataDir,
    root: 'tank/imp',
    run: ctx.fake.run,
    readMounts: ctx.fake.readMounts,
    readModuleVersion: () => '2.4.4',
    streams: {
      ...ctx.fake.streams,
      writeTo: async (_argv, input) => {
        const reader = input.getReader();

        await reader.read();

        ignoreRejection(
          reader.read(),
          'the write fails on the next line, which is what the test asserts on',
        );

        throw new Error('cannot receive: out of space');
      },
    },
  });

  ctx.stack.defer(() => backend.waitForReclaim());

  await backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const streams = backend.streams;

  invariant(streams !== undefined, 'a zfs backend receives streams');

  const cancelled: string[] = [];
  const begin = buildMockSendBegin();

  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(begin);
    },
    pull: () => new Promise<void>(() => {}),
    cancel: () => {
      cancelled.push('cancelled');
    },
  });

  const operationId = '01a23d77-ae04-73ab-9ed9-a7fc5be64ef8';

  const received = streams.receive(
    {
      stageKey: `fetch-${operationId}-`,
      artifactId: 'md-1',
      quotaBytes: 64 * 1024 * 1024,
      diskBytes: 4,
    },
    body,
  );

  await expect(received).rejects.toThrow('cannot receive: out of space');

  expect(cancelled).toStrictEqual(['cancelled']);
});

test('#streams.receive removes its staging when zfs recv fails and cancelling the stream it was given rejects', async () => {
  const ctx = setupTest();

  const backend = createZfsBackend({
    dataDir: ctx.dataDir,
    root: 'tank/imp',
    run: ctx.fake.run,
    readMounts: ctx.fake.readMounts,
    readModuleVersion: () => '2.4.4',
    streams: {
      ...ctx.fake.streams,
      writeTo: async (_argv, input) => {
        await input.getReader().read();

        throw new Error('cannot receive: out of space');
      },
    },
  });

  ctx.stack.defer(() => backend.waitForReclaim());

  await backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const streams = backend.streams;

  invariant(streams !== undefined, 'a zfs backend receives streams');

  const begin = buildMockSendBegin();

  const body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      controller.enqueue(begin);
    },
    cancel: () => Promise.reject(new Error('the sender is gone')),
  });

  const operationId = '01a23d77-ae04-73ab-9ed9-a7fc5be64ef8';

  const received = streams.receive(
    {
      stageKey: `fetch-${operationId}-`,
      artifactId: 'md-1',
      quotaBytes: 64 * 1024 * 1024,
      diskBytes: 4,
    },
    body,
  );

  await expect(received).rejects.toThrow('cannot receive: out of space');

  await backend.waitForReclaim();

  expect(ctx.fake.listDatasets().filter((name) => name.includes('fetch-'))).toStrictEqual([]);
});

test('#dropUnnamed keeps an artifact dataset that no row names unless it takes orphans', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set<string>(),
  });

  await ctx.backend.writeArtifactTree('img-named', () => Promise.resolve());
  await ctx.backend.writeArtifactTree('img-unknown', () => Promise.resolve());

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set(['img-named']),
    openOperationIds: new Set<string>(),
    templateKeys: new Set<string>(),
  };

  const kept = await ctx.backend.dropUnnamed(() => Promise.resolve(live), {
    isDryRun: false,
    isOrphans: false,
  });

  expect(kept).toStrictEqual({
    dropped: [],
    kept: [
      {
        kind: 'artifact',
        id: 'img-unknown',
        location: 'tank/imp/artifacts/img-unknown',
        bytes: expect.toBeNumber(),
        createdAt: ctx.fake.readCreatedAt('tank/imp/artifacts/img-unknown'),
        snapshots: [],
      },
    ],
  });

  const taken = await ctx.backend.dropUnnamed(() => Promise.resolve(live), {
    isDryRun: false,
    isOrphans: true,
  });

  await ctx.backend.waitForReclaim();

  expect(taken).toStrictEqual({ dropped: [{ kind: 'artifact', id: 'img-unknown' }], kept: [] });

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/artifacts/')),
  ).toStrictEqual(['tank/imp/artifacts/img-named']);
});

test('#dropUnnamed with orphans removes an artifact dataset named like a legacy key as its dry run lists it', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set<string>(),
  });

  await ctx.fake.run(['zfs', 'create', 'tank/imp/artifacts/imp-orphan']);

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set<string>(),
    templateKeys: new Set<string>(),
  };

  const listed = await ctx.backend.dropUnnamed(() => Promise.resolve(live), {
    isDryRun: true,
    isOrphans: true,
  });

  const removed = await ctx.backend.dropUnnamed(() => Promise.resolve(live), {
    isDryRun: false,
    isOrphans: true,
  });

  await ctx.backend.waitForReclaim();

  expect(listed).toStrictEqual({ dropped: [{ kind: 'artifact', id: 'imp-orphan' }], kept: [] });
  expect(removed).toStrictEqual(listed);

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/artifacts/')),
  ).toStrictEqual([]);
});

test('#removeImpDisk keeps the snapshot and the retired dataset of a pinned checkpoint of the legacy layout', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-pinned');
  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-loose');

  await ctx.backend.removeImpDisk('a', [
    { id: 'cp-pinned', key: 'a/cp-pinned', isPinned: true },
    { id: 'cp-loose', key: 'a/cp-loose', isPinned: false },
  ]);

  await ctx.backend.waitForReclaim();

  const retired = ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/'));

  expect(retired).toHaveLength(1);
  expect(ctx.fake.listSnapshots()).toContain(`${retired[0]}@cp-pinned`);
  expect(ctx.fake.listSnapshots()).not.toContain(`${retired[0]}@cp-loose`);
});

test('#removeArtifact lets the reclaim take the retired dataset of a pinned checkpoint of the legacy layout', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  await seedLegacyZfsCheckpoint(ctx.host, 'a', 'cp-pinned');

  await ctx.backend.removeImpDisk('a', [{ id: 'cp-pinned', key: 'a/cp-pinned', isPinned: true }]);
  await ctx.backend.removeArtifact('a/cp-pinned');
  await ctx.backend.waitForReclaim();

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  ).toStrictEqual([]);
});

test('#removeImpDisk keeps a pinned checkpoint of a new key and the reclaim takes the retired disk', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.captureArtifactDisk('cp-new', 'a');
  await ctx.backend.removeImpDisk('a', [{ id: 'cp-new', key: 'cp-new', isPinned: true }]);
  await ctx.backend.waitForReclaim();

  expect(ctx.fake.listDatasets()).toContain('tank/imp/artifacts/cp-new');

  expect(
    ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/retired/')),
  ).toStrictEqual([]);

  expect(ctx.fake.listDatasets()).not.toContain('tank/imp/disks/a');
});

test('#removeArtifact takes a checkpoint of a new key that outlived its imp', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', (directory) => {
    writeFileSync(join(directory, 'rootfs.ext4'), 'image');

    return Promise.resolve();
  });

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });
  await ctx.backend.captureArtifactDisk('cp-new', 'a');
  await ctx.backend.removeImpDisk('a', [{ id: 'cp-new', key: 'cp-new', isPinned: true }]);
  await ctx.backend.removeArtifact('cp-new');
  await ctx.backend.waitForReclaim();

  const left = ctx.fake.listDatasets().filter((name) => /\/(?:artifacts|retired)\/./u.test(name));

  expect(left).toStrictEqual([]);
});

test('#openStage makes the staging folder of a sleep in the memory folder of its imp', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const directory = await ctx.backend.openStage(buildSleepStageKey('imp-a', 'op1'));

  expect(directory).toBe(join(ctx.dataDir, 'mem', 'imp-a', 'new-op1'));
  expect(existsSync(directory)).toBeTrue();
});

test('#renameArtifact makes a dataset of a sleep stage, with its files, and removes the stage', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const key = buildSleepStageKey('imp-a', 'op1');

  const stage = await ctx.backend.openStage(key);

  writeFileSync(join(stage, 'vmstate'), 'state');
  writeFileSync(join(stage, 'mem'), 'memory');

  await ctx.backend.renameArtifact(key, 'sl-op1');

  expect({
    datasets: ctx.fake.listDatasets().filter((name) => name.startsWith('tank/imp/artifacts/')),
    memory: readFileSync(join(ctx.dataDir, 'artifacts', 'sl-op1', 'mem'), 'utf8'),
    isStageKept: existsSync(stage),
  }).toStrictEqual({
    datasets: ['tank/imp/artifacts/sl-op1'],
    memory: 'memory',
    isStageKept: false,
  });
});

test('#renameArtifact finds a sleep stage made a dataset when it runs again', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const key = buildSleepStageKey('imp-a', 'op1');

  const stage = await ctx.backend.openStage(key);

  writeFileSync(join(stage, 'vmstate'), 'state');
  writeFileSync(join(stage, 'mem'), 'memory');

  await ctx.backend.renameArtifact(key, 'sl-op1');

  await expect(ctx.backend.renameArtifact(key, 'sl-op1')).resolves.toBeUndefined();
});

test('#renameArtifact flushes the copied memory of a sleep stage to the disk before it returns', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const key = buildSleepStageKey('imp-a', 'op1');

  const stage = await ctx.backend.openStage(key);

  writeFileSync(join(stage, 'vmstate'), 'state');
  writeFileSync(join(stage, 'mem'), 'memory');

  await ctx.backend.renameArtifact(key, 'sl-op1');

  const directory = join(ctx.dataDir, 'artifacts', 'sl-op1');

  expect(ctx.flushes).toStrictEqual([
    { path: join(directory, 'vmstate'), isPresent: true },
    { path: join(directory, 'mem'), isPresent: true },
    { path: directory, isPresent: true },
  ]);
});

test('#renameArtifact keeps the sleep stage for retry when the final flush fails', async () => {
  const ctx = setupTest({ flush: () => Promise.reject(new Error('flush failed')) });

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const key = buildSleepStageKey('imp-a', 'op1');

  const stage = await ctx.backend.openStage(key);

  writeFileSync(join(stage, 'vmstate'), 'state');
  writeFileSync(join(stage, 'mem'), 'memory');

  await expect(ctx.backend.renameArtifact(key, 'sl-op1')).rejects.toThrow('flush failed');

  expect(readFileSync(join(stage, 'mem'), 'utf8')).toBe('memory');
});

test('#cloneMemory permits copy offload into and out of the sleep stage', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const firstKey = buildSleepStageKey('imp-a', 'op1');

  const first = await ctx.backend.openStage(firstKey);

  writeFileSync(join(first, 'vmstate'), 'state');
  writeFileSync(join(first, 'mem'), 'memory');

  await ctx.backend.renameArtifact(firstKey, 'sl-op1');

  const secondKey = buildSleepStageKey('imp-a', 'op2');

  const second = await ctx.backend.openStage(secondKey);

  writeFileSync(join(second, 'mem'), '');

  await ctx.backend.cloneMemory('sl-op1', secondKey);

  expect(readFileSync(join(second, 'mem'), 'utf8')).toBe('memory');

  expect(ctx.copies).toStrictEqual([
    ['--reflink=auto', '--sparse=auto'],
    ['--reflink=auto', '--sparse=auto'],
    ['--reflink=auto', '--sparse=auto'],
  ]);
});

test('#measureUsage counts the dataset of the sleep artifact of an imp for that imp', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  await seedLegacyZfsImage(ctx.host, 'sha256:9f2c', () => Promise.resolve());

  await ctx.backend.createImpDisk('a', { kind: 'artifact', key: 'sha256:9f2c' });

  const key = buildSleepStageKey('a', 'op1');

  const stage = await ctx.backend.openStage(key);

  writeFileSync(join(stage, 'vmstate'), 'state');
  writeFileSync(join(stage, 'mem'), 'memory');

  await ctx.backend.renameArtifact(key, 'sl-op1');

  const withSleep = await ctx.backend.measureUsage([
    { impId: 'a', checkpointIds: [], sleepKeys: ['sl-op1'] },
  ]);

  const withoutSleep = await ctx.backend.measureUsage([
    { impId: 'a', checkpointIds: [], sleepKeys: [] },
  ]);

  expect(
    (withSleep.imps.get('a')?.exclusiveBytes ?? 0) -
      (withoutSleep.imps.get('a')?.exclusiveBytes ?? 0),
  ).toBe(1_048_576);
});

test('#removeArtifact removes a sleep stage', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const stage = await ctx.backend.openStage(buildSleepStageKey('imp-a', 'op1'));

  await ctx.backend.removeArtifact(buildSleepStageKey('imp-a', 'op1'));

  expect(existsSync(stage)).toBeFalse();
});

test('#removeArtifact removes the memory files of an imported sleep', async () => {
  const ctx = setupTest();

  await ctx.backend.start({
    impIds: new Set(),
    checkpointIds: new Set(),
    imageDigests: new Set(),
    artifactKeys: new Set(),
    openOperationIds: new Set(),
    templateKeys: new Set(),
  });

  const directory = join(ctx.dataDir, 'mem', 'imp-a');

  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'vmstate'), 'state');
  writeFileSync(join(directory, 'mem'), 'memory');

  await ctx.backend.removeArtifact(buildLegacySleepKey('imp-a'));

  expect([
    existsSync(join(directory, 'vmstate')),
    existsSync(join(directory, 'mem')),
  ]).toStrictEqual([false, false]);
});

test('#start keeps both disks, their descendants and snapshots between the two swap renames', async () => {
  const ctx = setupTest();
  const id = '01934910-0fed-7ed6-93e8-adf6858daa73';
  const replacement = `tank/imp/staging/op-${id}`;
  const old = `tank/imp/staging/old-${id}`;
  const closed = 'tank/imp/staging/op-01934910-0fed-7ed6-93e8-adf6858daa74';

  const live = {
    impIds: new Set(['a']),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set([id]),
    templateKeys: new Set<string>(),
  };

  await ctx.backend.start(live);

  await runChecked(['zfs', 'create', 'tank/imp/disks/a'], {}, ctx.fake.run);

  const path = join(ctx.dataDir, 'seed');

  mkdirSync(path);

  await runChecked(['mount', '-t', 'zfs', 'tank/imp/disks/a', path], {}, ctx.fake.run);

  writeFileSync(join(path, 'rootfs.ext4'), 'before');

  await runChecked(['umount', path], {}, ctx.fake.run);
  await runChecked(['zfs', 'snapshot', 'tank/imp/disks/a@fork-source'], {}, ctx.fake.run);
  await runChecked(['mount', '-t', 'zfs', 'tank/imp/disks/a', path], {}, ctx.fake.run);

  writeFileSync(join(path, 'rootfs.ext4'), 'after');

  await runChecked(['umount', path], {}, ctx.fake.run);
  await runChecked(['zfs', 'clone', 'tank/imp/disks/a@fork-source', replacement], {}, ctx.fake.run);
  await runChecked(['zfs', 'create', `${replacement}/child`], {}, ctx.fake.run);
  await runChecked(['zfs', 'snapshot', `${replacement}/child@cp-unused`], {}, ctx.fake.run);
  await runChecked(['zfs', 'create', closed], {}, ctx.fake.run);
  await runChecked(['zfs', 'rename', 'tank/imp/disks/a', old], {}, ctx.fake.run);

  ctx.fake.crashBefore((command) => command.startsWith('zfs rename'));

  await expect(ctx.fake.run(['zfs', 'rename', replacement, 'tank/imp/disks/a'])).rejects.toThrow(
    StubZfsCrashError,
  );

  ctx.fake.restart(true);

  const restarted = ctx.startBackend();
  const before = ctx.fake.readTxg(replacement);

  await restarted.start(live);
  await restarted.dropUnnamed(() => Promise.resolve(live), { isDryRun: false, isOrphans: true });
  await restarted.waitForReclaim();

  expect(ctx.fake.listDatasets().filter((name) => name.includes('/staging/'))).toStrictEqual([
    old,
    replacement,
    `${replacement}/child`,
  ]);

  expect(readFileSync(join(ctx.dataDir, 'staging', `old-${id}`, 'rootfs.ext4'), 'utf8')).toBe(
    'after',
  );

  expect(readFileSync(join(ctx.dataDir, 'staging', `op-${id}`, 'rootfs.ext4'), 'utf8')).toBe(
    'before',
  );

  expect(ctx.fake.readTxg(replacement)).toBe(before);
  expect(ctx.fake.readOrigin(replacement)).toBe(`${old}@fork-source`);

  expect(ctx.fake.listSnapshots()).toStrictEqual([
    `${old}@fork-source`,
    `${replacement}/child@cp-unused`,
  ]);

  expect(ctx.fake.listDatasets()).not.toContain('tank/imp/disks/a');
});

test('#start retires a closed operation’s old disk without destroying a checkpoint still in use', async () => {
  const ctx = setupTest();
  const old = 'tank/imp/staging/old-01934910-0fed-7ed6-93e8-adf6858daa73';

  const live = {
    impIds: new Set(['a']),
    checkpointIds: new Set(['cp-kept']),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set<string>(),
    templateKeys: new Set<string>(),
  };

  await ctx.backend.start(live);

  await runChecked(['zfs', 'create', old], {}, ctx.fake.run);
  await runChecked(['zfs', 'snapshot', `${old}@cp-kept`], {}, ctx.fake.run);
  await runChecked(['zfs', 'clone', `${old}@cp-kept`, 'tank/imp/disks/a'], {}, ctx.fake.run);

  await ctx.startBackend().start(live);

  expect(ctx.fake.listDatasets()).not.toContain(old);
  expect(ctx.fake.readOrigin('tank/imp/disks/a')).toMatch(/^tank\/imp\/retired\/[^/]+@cp-kept$/u);
});

test.skipIf(readZfsTestPool() === null)(
  '#start preserves the GUIDs and clone origin of a real ZFS swap cut between renames',
  async () => {
    const ctx = setupTest();

    const pool = await ctx.createPoolBackend();

    const id = '01934910-0fed-7ed6-93e8-adf6858daa73';
    const replacement = `${pool.root}/staging/op-${id}`;
    const old = `${pool.root}/staging/old-${id}`;
    const disk = `${pool.root}/disks/a`;

    const live = {
      impIds: new Set(['a']),
      checkpointIds: new Set(['cp-one']),
      imageDigests: new Set<string>(),
      artifactKeys: new Set<string>(),
      openOperationIds: new Set([id]),
      templateKeys: new Set<string>(),
    };

    await pool.backend.start(live);

    await runChecked(['zfs', 'create', disk], {}, runCommand);

    const path = join(pool.dataDir, 'seed');

    mkdirSync(path);

    await runChecked(['mount', '-t', 'zfs', disk, path], {}, runCommand);

    writeFileSync(join(path, 'rootfs.ext4'), 'before');

    await runChecked(['umount', path], {}, runCommand);
    await runChecked(['zfs', 'snapshot', `${disk}@cp-one`], {}, runCommand);
    await runChecked(['mount', '-t', 'zfs', disk, path], {}, runCommand);

    writeFileSync(join(path, 'rootfs.ext4'), 'after');

    await runChecked(['umount', path], {}, runCommand);
    await runChecked(['zfs', 'clone', `${disk}@cp-one`, replacement], {}, runCommand);
    await runChecked(['zfs', 'rename', disk, old], {}, runCommand);

    const properties = [
      'zfs',
      'get',
      '-Hp',
      '-o',
      'name,property,value',
      'guid,origin',
      old,
      replacement,
    ];

    const before = await runChecked(properties, {}, runCommand);

    await pool.startBackend().start(live);

    const after = await runChecked(properties, {}, runCommand);

    expect(readFileSync(join(pool.dataDir, 'staging', `old-${id}`, 'rootfs.ext4'), 'utf8')).toBe(
      'after',
    );

    expect(readFileSync(join(pool.dataDir, 'staging', `op-${id}`, 'rootfs.ext4'), 'utf8')).toBe(
      'before',
    );

    expect(after).toBe(before);
    expect(before).toContain(`${old}@cp-one`);
  },
);

test.each([
  'op-',
  'old-incomplete',
  'op-01934910-0fed-7ed6-93e8-adf6858daa73-more',
  'future-stage',
])('#start leaves the unrecognized stage %s and its descendants alone', async (name) => {
  const ctx = setupTest();
  const dataset = `tank/imp/staging/${name}`;

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set(['01934910-0fed-7ed6-93e8-adf6858daa73']),
    templateKeys: new Set<string>(),
  };

  await ctx.backend.start(live);

  await runChecked(['zfs', 'create', dataset], {}, ctx.fake.run);
  await runChecked(['zfs', 'create', `${dataset}/child`], {}, ctx.fake.run);
  await runChecked(['zfs', 'snapshot', `${dataset}/child@bk-source`], {}, ctx.fake.run);

  await ctx.startBackend().start(live);

  expect(ctx.fake.listDatasets()).toContain(`${dataset}/child`);
  expect(ctx.fake.listSnapshots()).toStrictEqual([`${dataset}/child@bk-source`]);
});

test('#start keeps an open clone whose origin belongs to a completed replacement', async () => {
  const ctx = setupTest();
  const id = '01934910-0fed-7ed6-93e8-adf6858daa73';
  const clone = `tank/imp/staging/op-${id}`;
  const source = 'tank/imp/staging/op-01934910-0fed-7ed6-93e8-adf6858daa74';

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set([id]),
    templateKeys: new Set<string>(),
  };

  await ctx.backend.start(live);

  await runChecked(['zfs', 'create', source], {}, ctx.fake.run);
  await runChecked(['zfs', 'snapshot', `${source}@source`], {}, ctx.fake.run);
  await runChecked(['zfs', 'clone', `${source}@source`, clone], {}, ctx.fake.run);

  await ctx.startBackend().start(live);

  expect(ctx.fake.listDatasets()).not.toContain(source);
  expect(ctx.fake.readOrigin(clone)).toMatch(/^tank\/imp\/retired\/[^/]+@source$/u);
});

test('#start reclaims descendants before retiring a completed disk stage', async () => {
  const ctx = setupTest();
  const source = 'tank/imp/staging/old-01934910-0fed-7ed6-93e8-adf6858daa74';

  const live = {
    impIds: new Set<string>(),
    checkpointIds: new Set<string>(),
    imageDigests: new Set<string>(),
    artifactKeys: new Set<string>(),
    openOperationIds: new Set<string>(),
    templateKeys: new Set<string>(),
  };

  await ctx.backend.start(live);

  await runChecked(['zfs', 'create', source], {}, ctx.fake.run);
  await runChecked(['zfs', 'create', `${source}/child`], {}, ctx.fake.run);
  await runChecked(['zfs', 'create', `${source}/child/leaf`], {}, ctx.fake.run);
  await runChecked(['zfs', 'create', 'tank/imp/retired/unrelated'], {}, ctx.fake.run);

  await ctx.startBackend().start(live);

  expect(
    ctx.fake.listDatasets().filter((name) => /\/(?:staging|retired)\//u.test(name)),
  ).toStrictEqual([]);
});

test.skipIf(readZfsTestPool() === null)(
  'it keeps the first disk clone across a kill without sharing later writes on ZFS',
  async () => {
    await diskContract.checkClone('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it preserves a grown disk on replay and refuses to shrink it on ZFS',
  async () => {
    await diskContract.checkGrowth('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it reuses a completed capture after the guest changes the disk on ZFS',
  async () => {
    await diskContract.checkCapture('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it finds committed disk files after a kill on ZFS',
  async () => {
    await diskContract.checkCommit('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)('it repeats file removal after a kill on ZFS', async () => {
  await diskContract.checkRemoval('zfs');
});

test.skipIf(readZfsTestPool() === null)(
  'it repeats disk removal after a kill and keeps the files it was cloned from on ZFS',
  async () => {
    await diskContract.checkDiskRemoval('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it finds the files of an open sleep stage again after a kill on ZFS',
  async () => {
    await diskContract.checkSleepStage('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it keeps the disk, the saved files and open work through a start that follows a kill on ZFS',
  async () => {
    await diskContract.checkStart('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it repeats a sweep after a kill and keeps every live name on ZFS',
  async () => {
    await diskContract.checkSweep('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it repeats markMemoryUsed beside saved memory after a kill on ZFS',
  async () => {
    await diskContract.checkMemoryMark('zfs', 'markMemoryUsed');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it repeats clearMemoryMark beside saved memory after a kill on ZFS',
  async () => {
    await diskContract.checkMemoryMark('zfs', 'clearMemoryMark');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it repeats resolveDisk after a kill with a missing disk and a used memory mark on ZFS',
  async () => {
    await diskContract.checkRead('zfs', 'resolveDisk');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it repeats readDiskBytes after a kill with a missing disk and a used memory mark on ZFS',
  async () => {
    await diskContract.checkRead('zfs', 'readDiskBytes');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it repeats isMemoryUsed after a kill with a missing disk and a used memory mark on ZFS',
  async () => {
    await diskContract.checkRead('zfs', 'isMemoryUsed');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it repeats readRoom after a kill with a missing disk and a used memory mark on ZFS',
  async () => {
    await diskContract.checkRead('zfs', 'readRoom');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it retains every live name and a checkpoint pinned after its imp let go on ZFS',
  async () => {
    await diskContract.checkRetention('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it captures a frozen guest while another removal waits on ZFS',
  async () => {
    await diskContract.checkParallelCapture('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it restages a disk from another host after a kill on ZFS',
  async () => {
    await diskContract.checkStage('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it keeps the old disk and proves the swap after a kill on ZFS',
  async () => {
    await diskContract.checkSwap('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it repeats stage removal after a kill without losing the new disk on ZFS',
  async () => {
    await diskContract.checkDrop('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it leaves the disk unchanged after losing a stage on ZFS',
  async () => {
    await diskContract.checkLostStage('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it reports an unsettled swap when both disks are missing on ZFS',
  async () => {
    await diskContract.checkMissingDisks('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it restores a migrated checkpoint by its storage key on ZFS',
  async () => {
    await diskContract.checkMigratedDisk('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it remounts the old disk after the first rename fails on ZFS',
  async () => {
    await diskContract.checkRename('zfs', 'first');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it puts the old disk back after the second rename fails on ZFS',
  async () => {
    await diskContract.checkRename('zfs', 'second');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it leaves the swap unsettled after the replacement and repair both fail on ZFS',
  async () => {
    await diskContract.checkRename('zfs', 'both');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it finds the new disk after losing the second rename reply on ZFS',
  async () => {
    await diskContract.checkRename('zfs', 'reply');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it keeps the displaced disk when another disk appears after a swap on ZFS',
  async () => {
    await diskContract.checkConflict('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it clears a failed stage after a flush error on ZFS',
  async () => {
    await diskContract.checkFailedStage('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it installs and recognizes a disk without a prior imp directory on ZFS',
  async () => {
    await diskContract.checkInstall('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it refuses to install a stage with the wrong mark on ZFS',
  async () => {
    await diskContract.checkWrongMark('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it refuses to follow a link in place of a staged disk on ZFS',
  async () => {
    await diskContract.checkLink('zfs');
  },
);

test.skipIf(readZfsTestPool() === null)(
  'it repeats filename normalization on replay on ZFS',
  async () => {
    await diskContract.checkFilename('zfs');
  },
);
