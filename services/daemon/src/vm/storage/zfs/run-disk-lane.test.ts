import { expect, test } from 'bun:test';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { toSettledResult } from '@zgeoff/std';
import { createDiskDriver } from '../../../drivers/disk/create-disk-driver';
import { CAPTURE_ID, DISK_ID, FILES_ID, WORK_ID } from '../../../test-utils/disk/constants';
import { createDiskFixture } from '../../../test-utils/disk/create-disk-fixture';
import { createFixtureStorage } from '../../../test-utils/disk/create-fixture-storage';
import { toStageKey } from '../artifacts/to-stage-key';

async function setupTest() {
  const ctx = await createDiskFixture('stub-zfs');

  const controller = new AbortController();

  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const backend = createFixtureStorage(ctx.resource, async (argv, options) => {
    if (argv[1] === 'snapshot' && !controller.signal.aborted) {
      reached.resolve();

      await release.promise;
    }

    return ctx.command(argv, options);
  });

  await backend.createImpDisk(DISK_ID, { kind: 'empty' });

  writeFileSync(ctx.driver.resolveDisk(DISK_ID), 'disk');

  const driver = createDiskDriver(backend, ctx.command, () => controller.signal);

  return { controller, backend, driver, reached, release, source: ctx.driver };
}

test('it expires a queued capture without disturbing the snapshot that holds the lane', async () => {
  const ctx = await setupTest();

  const active = ctx.backend.captureArtifactDisk('active', DISK_ID);

  await ctx.reached.promise;

  const queued = toSettledResult(ctx.driver.captureDisk(DISK_ID, WORK_ID));

  const expired = new Error('waiting expired');

  ctx.controller.abort(expired);

  const outcome = await Promise.race([queued, ctx.source.readDiskBytes(DISK_ID)]);

  ctx.release.resolve();

  await active;
  await queued;

  expect(outcome).toMatchObject({ status: 'rejected', reason: expired });

  await expect(ctx.backend.readPartState(toStageKey(WORK_ID), 'disk')).resolves.toBe('missing');
  await expect(ctx.backend.readPartState('active', 'disk')).resolves.toBe('present');
});

test('it expires a queued removal without deleting files once the serial lane opens', async () => {
  const ctx = await createDiskFixture('stub-zfs');

  const controller = new AbortController();

  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const backend = createFixtureStorage(ctx.resource, async (argv, options) => {
    if (argv[1] === 'create' && argv.at(-1)?.endsWith('/active') === true) {
      held.resolve();

      await release.promise;
    }

    return ctx.command(argv, options);
  });

  await backend.writeArtifactTree(FILES_ID, (directory) => {
    writeFileSync(join(directory, 'disk.ext4'), 'source');

    return Promise.resolve();
  });

  const active = backend.createImpDisk('active', { kind: 'empty' });

  await held.promise;

  const driver = createDiskDriver(backend, ctx.command, () => controller.signal);
  const queued = toSettledResult(driver.removeFiles(FILES_ID));

  const expired = new Error('waiting expired');

  controller.abort(expired);

  const outcome = await Promise.race([queued, ctx.driver.readDiskBytes(DISK_ID)]);

  release.resolve();

  await active;
  await queued;

  await backend.stop();

  expect(outcome).toMatchObject({ status: 'rejected', reason: expired });

  await expect(backend.readPartState(FILES_ID, 'disk')).resolves.toBe('present');
});

test('it remounts the destination after the commit expired just as its rename succeeded', async () => {
  const ctx = await createDiskFixture('stub-zfs');

  const controller = new AbortController();

  const backend = createFixtureStorage(ctx.resource, async (argv, options) => {
    const result = await ctx.command(argv, options);

    if (argv[1] === 'rename' && result.exitCode === 0) {
      controller.abort(new Error('rename expired'));
    }

    return result;
  });

  await backend.createImpDisk(DISK_ID, { kind: 'empty' });

  writeFileSync(ctx.driver.resolveDisk(DISK_ID), 'before');

  await ctx.driver.captureDisk(DISK_ID, WORK_ID);

  const driver = createDiskDriver(backend, ctx.command, () => controller.signal);

  await expect(driver.commitStage(WORK_ID, CAPTURE_ID)).rejects.toThrow('rename expired');

  await ctx.driver.commitStage(WORK_ID, CAPTURE_ID);

  const path = await backend.openPart(CAPTURE_ID, 'disk');

  expect(readFileSync(path, 'utf8')).toBe('before');
});

test('it preserves the cancellation reason when the clone command rejects during drain', async () => {
  const ctx = await createDiskFixture('stub-zfs');

  const controller = new AbortController();

  const backend = createFixtureStorage(ctx.resource, (argv, options) => {
    if (argv[1] === 'clone') {
      controller.abort(new Error('capture expired'));

      return Promise.reject(new Error('pipe failed'));
    }

    return ctx.command(argv, options);
  });

  await backend.createImpDisk(DISK_ID, { kind: 'empty' });

  const driver = createDiskDriver(backend, ctx.command, () => controller.signal);

  await expect(driver.captureDisk(DISK_ID, WORK_ID)).rejects.toThrow('capture expired');
});

test('it finishes a clone that expired before the first mount without restarting impd', async () => {
  const ctx = await createDiskFixture('stub-zfs');

  const controller = new AbortController();

  const backend = createFixtureStorage(ctx.resource, async (argv, options) => {
    const result = await ctx.command(argv, options);

    if (argv[1] === 'clone' && result.exitCode === 0) {
      controller.abort(new Error('clone expired'));
    }

    return result;
  });

  await backend.writeArtifactTree(FILES_ID, (directory) => {
    writeFileSync(join(directory, 'disk.ext4'), 'captured');

    return Promise.resolve();
  });

  const driver = createDiskDriver(backend, ctx.command, () => controller.signal);

  await expect(driver.createDisk(DISK_ID, FILES_ID)).rejects.toThrow('clone expired');

  await ctx.driver.createDisk(DISK_ID, FILES_ID);

  expect(readFileSync(ctx.driver.resolveDisk(DISK_ID), 'utf8')).toBe('captured');
});

test('it finds the original ZFS capture when the clone took effect but its command rejected', async () => {
  const ctx = await createDiskFixture('stub-zfs');

  const controller = new AbortController();

  const backend = createFixtureStorage(ctx.resource, async (argv, options) => {
    const result = await ctx.command(argv, options);

    if (argv[1] === 'clone' && result.exitCode === 0) {
      controller.abort(new Error('capture expired'));
      throw new Error('lost the result');
    }

    return result;
  });

  await backend.createImpDisk(DISK_ID, { kind: 'empty' });

  writeFileSync(ctx.driver.resolveDisk(DISK_ID), 'original');

  const driver = createDiskDriver(backend, ctx.command, () => controller.signal);

  await expect(driver.captureDisk(DISK_ID, WORK_ID)).rejects.toThrow('capture expired');

  writeFileSync(driver.resolveDisk(DISK_ID), 'newer');

  await ctx.driver.captureDisk(DISK_ID, WORK_ID);

  const path = await backend.openPart(toStageKey(WORK_ID), 'disk');

  expect(readFileSync(path, 'utf8')).toBe('original');
});

test('it drops a newly created snapshot when the command loses its reply', async () => {
  const ctx = await createDiskFixture('stub-zfs');

  const backend = createFixtureStorage(ctx.resource, async (argv, options) => {
    const result = await ctx.command(argv, options);

    if (argv[1] === 'snapshot' && result.exitCode === 0) {
      throw new Error('lost snapshot reply');
    }

    return result;
  });

  const driver = createDiskDriver(backend, ctx.command);

  await backend.createImpDisk(DISK_ID, { kind: 'empty' });

  await expect(driver.captureDisk(DISK_ID, WORK_ID)).rejects.toThrow('lost snapshot reply');

  const listing = await ctx.command(['zfs', 'list', '-H', '-r', 'tank/disk/disks/reed']);

  expect(listing.exitCode).toBe(0);
  expect(listing.stdout).not.toContain('@fork-');
});

test('it keeps the lost snapshot reply as the error if cleanup also fails', async () => {
  const ctx = await createDiskFixture('stub-zfs');

  const releases: string[] = [];

  const backend = createFixtureStorage(ctx.resource, async (argv, options) => {
    if (argv[1] === 'destroy') {
      releases.push('attempted');
      throw new Error('release failed');
    }

    const result = await ctx.command(argv, options);

    if (argv[1] === 'snapshot' && result.exitCode === 0) {
      throw new Error('lost snapshot reply');
    }

    return result;
  });

  const driver = createDiskDriver(backend, ctx.command);

  await backend.createImpDisk(DISK_ID, { kind: 'empty' });

  await expect(driver.captureDisk(DISK_ID, WORK_ID)).rejects.toThrow('lost snapshot reply');

  expect(releases).toStrictEqual(['attempted']);
});
