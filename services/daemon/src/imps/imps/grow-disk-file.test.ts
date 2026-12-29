import { expect, onTestFinished, test } from 'bun:test';
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readOperationsOfKind } from '@impz/durable';
import { runCommand } from '@impz/process-bun';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { createImp, readImpByName } from '../../platform/db/list-imps';
import { runChecked } from '../../platform/process/run-checked';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { buildStubDiskTools } from '../../test-utils/imps/build-stub-disk-tools';
import { getStubPid } from '../../test-utils/imps/get-stub-pid';
import { buildOperationKiller } from '../../test-utils/platform/build-operation-killer';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { buildTestVmPaths } from '../../test-utils/vm/build-test-vm-paths';
import { buildImpPaths } from '../../vm/storage/build-imp-paths';
import { growFilesystem } from './grow-disk-file';

async function setupTest(
  config: Readonly<{
    growFilesystem?: (disk: string) => Promise<boolean>;
    boundaries?: NonNullable<Parameters<typeof startTestImpd>[1]>['boundaries'];
  }> = {},
) {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const harness = await startTestImpd(stack, {
    ...(config.boundaries !== undefined && { boundaries: config.boundaries }),
    cloneDisk: async (source, target) => {
      await runChecked(['cp', '--sparse=always', source, target], {}, runCommand);
    },
    ...(config.growFilesystem !== undefined && { growFilesystem: config.growFilesystem }),
  });

  const directory = mkdtempSync(join(tmpdir(), 'impd-grow-test-'));

  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  return Object.assign(harness, { directory });
}

test('it makes a new disk the size asked for', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const lines = captureImpdLogs();

  const created = await createReadyImp(ctx.client, { name: 'sized', diskMib: 2048 });
  const imp = await readImpByName(ctx.db, 'sized');

  // the clone takes as long as the host's copy takes, so the line matches any duration
  expect(lines).toContainEqual(
    expect.stringMatching(/^INFO impd\.imps imp=sized disk cloned in \d+ms$/v),
  );

  expect(created.diskMib).toBe(2048);
  expect(statSync(buildImpPaths(ctx.dataDir, created.id).disk).size).toBe(2 * 1024 ** 3);
  expect(imp?.isDiskGrowPending).toBeFalse();
});

test('it grows the filesystem of a new disk on the host before the first boot', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'sized', diskMib: 2048 });

  expect(ctx.filesystemGrows).toStrictEqual([buildImpPaths(ctx.dataDir, created.id).disk]);
});

test('it leaves an unclean filesystem of a new disk for its boot to grow, and says so', async () => {
  const disk = buildStubDiskTools();

  disk.setUnclean(true);

  const ctx = await setupTest({ growFilesystem: disk.growFilesystem });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'sized', diskMib: 2048 });

  expect(created.state).toBe('running');
  expect(disk.grows).toStrictEqual([buildImpPaths(ctx.dataDir, created.id).disk]);

  expect(ctx.logs).toContain(
    'INFO impd.imps imp=sized the filesystem was not unmounted cleanly; its boot grows it',
  );
});

test('it refuses a disk smaller than its image filesystem', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('big');

  truncateSync(`${ctx.dataDir}/images/big/rootfs.ext4`, 3 * 1024 ** 3);

  await expect(
    createReadyImp(ctx.client, { name: 'small', image: 'big', diskMib: 2048 }),
  ).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: "a disk of 2.0 GiB is smaller than the image's filesystem (3.0 GiB)",
  });
});

test('it sizes a disk asked for no size to its image filesystem, with no grow', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('big');

  truncateSync(`${ctx.dataDir}/images/big/rootfs.ext4`, 3 * 1024 ** 3);

  const fitted = await createReadyImp(ctx.client, { name: 'fitted', image: 'big' });

  expect(fitted.diskMib).toBe(3072);
  expect(ctx.filesystemGrows).toBeEmpty();
});

test('it grows a stopped disk and its filesystem on the host at a resize', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });

  await ctx.client.imps.stop({ name: 'dev' });

  const lines = captureImpdLogs();

  const grown = await ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 4096 });

  const disk = buildImpPaths(ctx.dataDir, created.id).disk;

  const imp = await readImpByName(ctx.db, 'dev');

  expect(grown.diskMib).toBe(4096);
  expect(statSync(disk).size).toBe(4 * 1024 ** 3);
  expect(imp?.isDiskGrowPending).toBeFalse();
  expect(ctx.filesystemGrows).toStrictEqual([disk, disk]);
  expect(ctx.fake.grows).toBeEmpty();
  expect(lines).toStrictEqual(['INFO impd.imps imp=dev disk grown to 4096 MiB']);
});

test('it grows a stopped disk at a resize, and logs why, when the host cannot grow its filesystem', async () => {
  const ctx = await setupTest({
    growFilesystem: () => Promise.reject(new Error('resize2fs exited 1: bad superblock')),
  });

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });

  await ctx.client.imps.stop({ name: 'dev' });

  const lines = captureImpdLogs();

  const grown = await ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 4096 });
  const row = await readImpByName(ctx.db, 'dev');

  expect(row?.isDiskGrowPending).toBeTrue();
  expect(grown.diskMib).toBe(4096);
  expect(statSync(buildImpPaths(ctx.dataDir, created.id).disk).size).toBe(4 * 1024 ** 3);

  expect(lines).toStrictEqual([
    'INFO impd.imps imp=dev disk grown to 4096 MiB',
    'WARNING impd.imps imp=dev the host could not grow the filesystem: resize2fs exited 1: bad superblock',
  ]);
});

test('it refuses to shrink a disk', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', diskMib: 4096 });

  await ctx.client.imps.stop({ name: 'dev' });

  await expect(ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 3072 })).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'a disk of 3.0 GiB is smaller than the disk now; a disk only grows (4.0 GiB)',
  });
});

test('it refuses to resize the disk of an imp still being created', async () => {
  const ctx = await setupTest();
  const image = await ctx.createTestImage('base');

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: image.name, imageArtifactId: image.id }),
  );

  await expect(ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 4096 })).rejects.toMatchObject({
    code: 'INVALID_STATE',
  });
});

test('it grows the filesystem of a running guest at once', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });

  await ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 3072 });

  const disk = buildImpPaths(ctx.dataDir, created.id).disk;

  expect(ctx.fake.grows).toStrictEqual([{ disk, diskBytes: 3 * 1024 ** 3 }]);
  expect(ctx.filesystemGrows).toStrictEqual([disk]);
});

test('it marks the grow pending when a running guest fails to grow', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });

  ctx.fake.queue('grow', 'fail');

  const lines = captureImpdLogs();
  const resizing = ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 4096 });

  await expect(resizing).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

  await expect(resizing).rejects.toThrow(
    'the disk grew, but the guest did not grow its filesystem (its next wake or boot does)',
  );

  const imp = await readImpByName(ctx.db, 'dev');

  expect(statSync(buildImpPaths(ctx.dataDir, created.id).disk).size).toBe(4 * 1024 ** 3);
  expect(imp?.isDiskGrowPending).toBeTrue();

  expect(lines).toStrictEqual([
    'INFO impd.imps imp=dev disk grown to 4096 MiB',
    'WARNING impd.imps imp=dev the guest did not grow into its disk: grow failed',
  ]);
});

test('it retries a failed guest grow at the next wake', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });

  ctx.fake.queue('grow', 'fail');

  await expect(ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 4096 })).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
  });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.wake({ name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(ctx.fake.grows.at(-1)).toStrictEqual({
    disk: buildImpPaths(ctx.dataDir, created.id).disk,
    diskBytes: 4 * 1024 ** 3,
  });

  expect(imp?.isDiskGrowPending).toBeFalse();
});

test('it leaves the grow to the next boot for an agent from before grow', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });

  ctx.fake.queue('grow', 'die');

  await expect(ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 5120 })).rejects.toMatchObject({
    code: 'AGENT_OUTDATED',
    message:
      "the disk grew, but the imp's agent is too old to grow its filesystem while it runs; its next boot does (stop and start the imp)",
  });
});

test('it marks the grow of a sleeping guest pending, with no grow call', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 3072 });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(statSync(buildImpPaths(ctx.dataDir, created.id).disk).size).toBe(3 * 1024 ** 3);
  expect(imp?.isDiskGrowPending).toBeTrue();
  expect(ctx.fake.grows).toBeEmpty();
});

test('it grows a sleeping guest when it wakes', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 3072 });
  await ctx.client.imps.wake({ name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(ctx.fake.grows.map((grow) => grow.diskBytes)).toStrictEqual([3 * 1024 ** 3]);
  expect(imp?.isDiskGrowPending).toBeFalse();
});

test('it clears a pending grow at a cold boot, with no grow call', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });

  await ctx.client.imps.sleep({ name: 'dev' });
  await ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 3072 });
  await ctx.client.imps.stop({ name: 'dev' });
  await ctx.client.imps.start({ name: 'dev' });

  const imp = await readImpByName(ctx.db, 'dev');

  expect(ctx.fake.grows).toBeEmpty();
  expect(imp?.isDiskGrowPending).toBeFalse();
});

test('it keeps the disk size in a checkpoint', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });

  const checkpoint = await ctx.client.checkpoints.create({ name: 'dev', label: 'small' });

  expect(checkpoint.diskMib).toBe(2048);
});

test('it gives a fork from a checkpoint the disk size of the checkpoint', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });

  await ctx.client.checkpoints.create({ name: 'dev', label: 'small' });
  await ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 5120 });

  const fork = await ctx.client.imps.fork({ source: 'dev', name: 'copy', checkpoint: 'small' });

  expect(fork.diskMib).toBe(2048);
});

test('it gives a live fork the disk size of its source now', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });

  await ctx.client.checkpoints.create({ name: 'dev', label: 'small' });
  await ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 5120 });

  const live = await ctx.client.imps.fork({ source: 'dev', name: 'live' });

  expect(live.diskMib).toBe(5120);
});

test('it gives a restored imp the disk size of the checkpoint', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const created = await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });

  await ctx.client.checkpoints.create({ name: 'dev', label: 'small' });
  await ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 5120 });

  const restored = await ctx.client.checkpoints.restore({ name: 'dev', checkpoint: 'small' });
  const imp = await readImpByName(ctx.db, 'dev');

  expect(restored.diskMib).toBe(2048);
  expect(statSync(buildImpPaths(ctx.dataDir, created.id).disk).size).toBe(2 * 1024 ** 3);
  expect(imp?.isDiskGrowPending).toBeFalse();
});

test('it refuses a sleep the disk has no room for, and keeps the VM running', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048, memoryMib: 1024 });

  ctx.diskUsage.usedBytes = 94.5 * 1024 ** 3;
  ctx.diskUsage.availableBytes = 5.5 * 1024 ** 3;

  await expect(ctx.client.imps.sleep({ name: 'dev' })).rejects.toMatchObject({ code: 'DISK_FULL' });

  const dev = await ctx.client.imps.get({ name: 'dev' });

  expect(dev.state).toBe('running');
});

test('it refuses a create past the disk reserve', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  ctx.diskUsage.usedBytes = 96 * 1024 ** 3;
  ctx.diskUsage.availableBytes = 4 * 1024 ** 3;

  await expect(createReadyImp(ctx.client, { name: 'more' })).rejects.toMatchObject({
    code: 'DISK_FULL',
  });
});

test('it refuses a resize past the disk reserve', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });

  ctx.diskUsage.usedBytes = 96 * 1024 ** 3;
  ctx.diskUsage.availableBytes = 4 * 1024 ** 3;

  await expect(ctx.client.imps.resizeDisk({ name: 'dev', diskMib: 3072 })).rejects.toMatchObject({
    code: 'DISK_FULL',
  });
});

test('it refuses a checkpoint past the disk reserve', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });

  ctx.diskUsage.usedBytes = 96 * 1024 ** 3;
  ctx.diskUsage.availableBytes = 4 * 1024 ** 3;

  await expect(ctx.client.checkpoints.create({ name: 'dev' })).rejects.toMatchObject({
    code: 'DISK_FULL',
  });
});

test('it refuses a restore past the disk reserve while the guest is still running', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'reed', diskMib: 2048 });

  await ctx.client.checkpoints.create({ name: 'reed', label: 'older' });

  ctx.diskUsage.usedBytes = 96 * 1024 ** 3;
  ctx.diskUsage.availableBytes = 4 * 1024 ** 3;

  await expect(
    ctx.client.checkpoints.restore({ name: 'reed', checkpoint: 'older' }),
  ).rejects.toMatchObject({
    code: 'DISK_FULL',
    data: { availableBytes: 4 * 1024 ** 3, requestedBytes: 0 },
  });

  const imp = await ctx.client.imps.get({ name: 'reed' });
  const operations = await ctx.client.operations.list();

  expect(imp.state).toBe('running');
  expect(operations.some((work) => work.kind === 'imp.restore')).toBeFalse();
});

test('it wakes a sleeping imp past the disk reserve', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'idle', diskMib: 2048 });

  await ctx.client.imps.sleep({ name: 'idle' });

  ctx.diskUsage.usedBytes = 96 * 1024 ** 3;
  ctx.diskUsage.availableBytes = 4 * 1024 ** 3;

  const woken = await ctx.client.imps.wake({ name: 'idle' });

  expect(woken.state).toBe('running');
});

test('it reports the reserve, the low disk and the imp disks in system info', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'dev', diskMib: 2048 });
  await createReadyImp(ctx.client, { name: 'idle', diskMib: 2048 });

  ctx.diskUsage.usedBytes = 96 * 1024 ** 3;
  ctx.diskUsage.availableBytes = 4 * 1024 ** 3;

  const info = await ctx.client.system.info();

  expect(info.storage.reserveBytes).toBe(5 * 1024 ** 3);
  expect(info.storage.isLow).toBeTrue();
  expect(info.storage.impDiskBytes).toBe(4 * 1024 ** 3);
});

test.skipIf(Bun.which('mkfs.ext4') === null || Bun.which('resize2fs') === null)(
  'it grows a clean filesystem to fill its file',
  async () => {
    const ctx = await setupTest();

    const disk = join(ctx.directory, 'disk.ext4');

    writeFileSync(disk, '');
    truncateSync(disk, 64 * 1024 * 1024);

    await runChecked(['mkfs.ext4', '-q', '-F', '-b', '4096', disk], {}, runCommand);

    truncateSync(disk, 256 * 1024 * 1024);

    const isGrown = await growFilesystem(disk, runCommand);
    const header = await runChecked(['dumpe2fs', '-h', disk], {}, runCommand);

    expect(isGrown).toBeTrue();
    expect(header).toMatch(/^Block count:\s+65536$/mu);
  },
);

test.skipIf(Bun.which('mkfs.ext4') === null || Bun.which('resize2fs') === null)(
  'it leaves the new inode tables of a grown filesystem as holes a check accepts',
  async () => {
    const ctx = await setupTest();

    const disk = join(ctx.directory, 'disk.ext4');

    writeFileSync(disk, '');
    truncateSync(disk, 64 * 1024 * 1024);

    await runChecked(['mkfs.ext4', '-q', '-F', '-b', '4096', disk], {}, runCommand);

    truncateSync(disk, 256 * 1024 * 1024);

    const allocatedBefore = statSync(disk).blocks * 512;

    const isGrown = await growFilesystem(disk, runCommand);

    const allocatedAfter = statSync(disk).blocks * 512;

    const header = await runChecked(['dumpe2fs', '-h', disk], {}, runCommand);

    expect(isGrown).toBeTrue();
    expect(header).toMatch(/^Block count:\s+65536$/mu);
    expect(allocatedAfter - allocatedBefore).toBeLessThan(1024 * 1024);

    await expect(runChecked(['e2fsck', '-fn', disk], {}, runCommand)).toResolve();
  },
);

test.skipIf(Bun.which('mkfs.ext4') === null || Bun.which('resize2fs') === null)(
  'it leaves an unclean filesystem for the guest to grow',
  async () => {
    const ctx = await setupTest();

    const disk = join(ctx.directory, 'disk.ext4');

    writeFileSync(disk, '');
    truncateSync(disk, 64 * 1024 * 1024);

    await runChecked(['mkfs.ext4', '-q', '-F', '-b', '4096', disk], {}, runCommand);

    // A VM killed with its filesystem mounted leaves this state.
    await runChecked(['debugfs', '-w', '-R', 'ssv state 0', disk], {}, runCommand);

    truncateSync(disk, 256 * 1024 * 1024);

    const isGrown = await growFilesystem(disk, runCommand);
    const header = await runChecked(['dumpe2fs', '-h', disk], {}, runCommand);

    expect(isGrown).toBeFalse();
    expect(header).toMatch(/^Block count:\s+16384$/mu);
  },
);

test('it returns the same size without another operation or fitting a pending guest', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const name = 'pine';

  await createReadyImp(ctx.client, { name, diskMib: 1024 });

  ctx.fake.queue('grow', 'fail');

  await expect(ctx.client.imps.resizeDisk({ name, diskMib: 2048 })).rejects.toMatchObject({
    code: 'INTERNAL_SERVER_ERROR',
  });

  ctx.diskUsage.availableBytes = 0;

  const current = await ctx.client.imps.resizeDisk({ name, diskMib: 2048 });
  const work = await readOperationsOfKind(ctx.db, 'imp.grow');
  const row = await readImpByName(ctx.db, name);

  expect(current.diskMib).toBe(2048);
  expect(row?.isDiskGrowPending).toBeTrue();
  expect(work).toHaveLength(1);
  expect(work[0]?.state).toBe('succeeded');
});

test('it rejects a resize before allocating work if the stopped VM survived', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const name = 'birch';

  const created = await createReadyImp(ctx.client, { name, diskMib: 1024 });

  ctx.fake.queue('stop', 'fail');

  await expect(ctx.client.imps.stop({ name })).rejects.toMatchObject({
    code: 'VM_ALIVE',
    defined: true,
    cause: { response: { status: 409 } },
  });

  await expect(ctx.client.imps.resizeDisk({ name, diskMib: 2048 })).rejects.toMatchObject({
    code: 'VM_ALIVE',
    defined: true,
    cause: { response: { status: 409 } },
  });

  const work = await readOperationsOfKind(ctx.db, 'imp.grow');

  expect(work).toBeEmpty();
  expect(statSync(ctx.storage.resolveImpPaths(created.id).disk).size).toBe(1024 ** 3);
  expect(ctx.filesystemGrows).toHaveLength(1);
});

test('it leaves the fit pending when an unrecorded VM owns a stopped disk', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const name = 'birch';

  const created = await createReadyImp(ctx.client, { name, diskMib: 1024 });

  await ctx.client.imps.stop({ name });

  const paths = buildTestVmPaths(ctx.dataDir, created.id);
  const pid = ctx.fake.spawnOrphan({ paths, pidFile: false });

  await ctx.client.imps.resizeDisk({ name, diskMib: 2048 });

  const row = await readImpByName(ctx.db, name);

  expect(row).toMatchObject({
    state: 'stopped',
    isDiskGrowPending: true,
    diskBytes: 2 * 1024 ** 3,
  });

  expect(ctx.fake.alive.has(pid)).toBeTrue();
  expect(ctx.filesystemGrows).toHaveLength(1);
});

test.each(['missing', 'unchanged', 'lost reply'] as const)(
  'it reads back the actual size after truncate reports %s',
  async (outcome) => {
    let resize = false;

    const ctx = await setupTest({
      boundaries: {
        runCommand: (argv, options) => {
          if (resize && argv[0] === 'truncate') {
            const file = argv.at(-1);

            invariant(file !== undefined);

            if (outcome === 'missing') {
              rmSync(file);
            }

            if (outcome === 'lost reply') {
              truncateSync(file, 3 * 1024 ** 3);
            }

            return Promise.reject(new Error('no reply'));
          }

          return runCommand(argv, options);
        },
      },
    });

    await ctx.createTestImage('ubuntu');

    const name = 'cedar';

    const created = await createReadyImp(ctx.client, { name, diskMib: 1024 });
    const original = await readImpByName(ctx.db, name);

    invariant(original);

    resize = true;

    const request = ctx.client.imps.resizeDisk({ name, diskMib: 2048 });

    await (outcome === 'lost reply'
      ? expect(request).resolves.toMatchObject({ diskMib: 3072 })
      : expect(request).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' }));

    const row = await readImpByName(ctx.db, name);
    const [work] = await readOperationsOfKind(ctx.db, 'imp.grow');

    expect(ctx.fake.alive.has(getStubPid(ctx.fake, original))).toBeTrue();

    if (outcome === 'lost reply') {
      expect(work?.state).toBe('succeeded');

      expect(ctx.fake.grows).toStrictEqual([
        { disk: ctx.storage.resolveImpPaths(created.id).disk, diskBytes: 3 * 1024 ** 3 },
      ]);
    } else {
      const state = outcome === 'missing' ? 'error' : 'running';

      expect(row).toMatchObject({ vmId: original.vmId, state, diskBytes: original.diskBytes });
      expect(work?.state).toBe('failed');
      expect(ctx.fake.grows).toBeEmpty();
    }
  },
);

test('it rechecks the caller at queue time after waiting for the disk budget', async () => {
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();

  onTestFinished(() => {
    resume.resolve();
  });

  let resize = false;

  const ctx = await setupTest({
    boundaries: {
      readDiskSpace: async () => {
        if (resize) {
          reached.resolve();

          await resume.promise;
        }

        return { usedBytes: 0, availableBytes: 1024 ** 4 };
      },
    },
  });

  await ctx.createTestImage('ubuntu');

  const name = 'maple';

  await createReadyImp(ctx.client, { name, diskMib: 1024 });

  const token = await ctx.client.tokens.create({ name: 'manager', scope: 'manage' });

  const client = ctx.buildClient(token.secret);

  resize = true;

  const request = client.imps.resizeDisk({ name, diskMib: 2048 });

  await Promise.race([request, reached.promise]);
  await ctx.client.tokens.remove({ name: 'manager' });

  resume.resolve();

  await expect(request).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const work = await readOperationsOfKind(ctx.db, 'imp.grow');

  expect(work).toBeEmpty();
});

test.each([
  'Filesystem state: clean',
  'Filesystem state: clean\nFilesystem features:\nJournal inode: 8',
  'Filesystem state: clean\nFilesystem features: needs_recovery extent',
  'Filesystem state: clean\nFilesystem features: ???',
])('it never runs resize2fs after this incomplete or unsafe header %s', async (header) => {
  const calls: string[] = [];

  const fitted = await growFilesystem('/disk', (argv) => {
    calls.push(argv.join(' '));

    return Promise.resolve({ exitCode: 0, stdout: header, stderr: '' });
  });

  expect(fitted).toBeFalse();
  expect(calls).toStrictEqual(['dumpe2fs -h /disk']);
});

test('it refuses to fit a stopped disk when its VM group file is corrupt', async () => {
  const ctx = await setupTest();

  await ctx.createTestImage('ubuntu');

  const name = 'fir';

  const created = await createReadyImp(ctx.client, { name, diskMib: 1024 });

  await ctx.client.imps.stop({ name });

  const group = buildTestVmPaths(ctx.dataDir, created.id).groupFile;

  mkdirSync(dirname(group), { recursive: true });
  writeFileSync(group, '{');

  await ctx.client.imps.resizeDisk({ name, diskMib: 2048 });

  const row = await readImpByName(ctx.db, name);

  expect(row?.isDiskGrowPending).toBeTrue();
  expect(ctx.filesystemGrows).toHaveLength(1);
});

test('it holds the turn before reading a dirty header while an orphaned filesystem writer lives', async () => {
  const cut = buildOperationKiller({
    step: { kind: 'imp.grow', name: 'fit', state: 'running' },
    moment: 'after-commit',
    stopAt: 1,
  });

  const waiting = Promise.withResolvers<void>();
  let recovering = false;
  let headers = 0;

  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const ctx = await startTestImpd(stack, {
    wrapDatabase: cut.wrap,
    boundaries: {
      runCommand: (argv, options) => {
        const command = runCommand(argv, options);

        if (recovering && argv[0] === 'sh' && argv[2]?.includes('flock') === true) {
          waiting.resolve();
        }

        return command;
      },
    },
    growFilesystem: (disk) => {
      if (!recovering) {
        return Promise.resolve(true);
      }

      return growFilesystem(disk, (argv) => {
        headers += 1;

        expect(argv[0]).toBe('dumpe2fs');

        return Promise.resolve({
          exitCode: 0,
          stdout: 'Filesystem state: dirty\nFilesystem features: needs_recovery\n',
          stderr: '',
        });
      });
    },
  });

  await ctx.createTestImage('ubuntu');

  const name = 'aspen';

  const imp = await createReadyImp(ctx.client, { name, diskMib: 1024 });

  const disk = ctx.storage.resolveImpPaths(imp.id).disk;

  await ctx.client.imps.stop({ name });
  await Promise.race([ctx.client.imps.resizeDisk({ name, diskMib: 2048 }), cut.stopped]);

  const entered = join(ctx.dataDir, 'entered');
  const release = join(ctx.dataDir, 'release');

  await runChecked(['mkfifo', release], {}, runCommand);

  const gate = openSync(release, 'r+');

  // Use the real host lock and subprocess adapter. Only the filesystem tool is a stand-in.
  writeFileSync(
    join(ctx.dataDir, 'resize2fs'),
    ['#!/bin/sh', 'exec 8< "$RELEASE"', 'touch "$ENTERED"', 'timeout 10 cat <&8 >/dev/null'].join(
      '\n',
    ),
    { mode: 0o700 },
  );

  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      [
        "import {runCommand} from '@impz/process-bun';",
        "import {resizeFilesystem} from '../../vm/storage/wait-for-disk-writer.ts';",
        'await resizeFilesystem(process.env.DISK,runCommand);',
      ].join('\n'),
    ],
    {
      cwd: import.meta.dir,
      env: {
        PATH: [ctx.dataDir, process.env['PATH']].join(':'),
        DISK: disk,
        ENTERED: entered,
        RELEASE: release,
      },
      stderr: 'inherit',
    },
  );

  try {
    await waitFor(() => {
      expect(existsSync(entered)).toBeTrue();
    });

    child.kill('SIGKILL');

    await child.exited;

    recovering = true;

    await ctx.restartImpd();

    await waiting.promise;

    const probe = await runCommand([
      'sh',
      '-c',
      'exec 9< "$(dirname "$1")" && flock -n 9',
      'sh',
      disk,
    ]);

    expect(probe.exitCode).toBe(1);

    const turn = await ctx.impd.imps.tryWithImp(imp.id, () => Promise.resolve(null));

    expect(turn.ran).toBeFalse();
    expect(headers).toBe(0);
  } finally {
    closeSync(gate);

    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
    }
  }

  await waitFor(async () => {
    const [work] = await readOperationsOfKind(ctx.db, 'imp.grow');

    expect(work?.state).toBe('succeeded');
  });

  const row = await readImpByName(ctx.db, name);

  expect(row?.isDiskGrowPending).toBeTrue();
  expect(headers).toBe(1);
});
