import { expect, onTestFinished, test } from 'bun:test';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { buildStubStorageFaults } from './build-stub-storage-faults';

async function setupTest() {
  const dataDir = await mkdtemp(join(tmpdir(), 'storage-faults-'));

  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));

  const backend = createXfsBackend({
    run: runCommand,
    now: Date.now,
    dataDir,
    cloneFile: (source, target) => copyFile(source, target),
  });

  return { dataDir, backend };
}

test('it opens a move source through the wrapped backend while no fault is set', async () => {
  const ctx = await setupTest();

  const storage = buildStubStorageFaults().wrap(ctx.backend);

  const source = await storage.openMoveSource([{ id: 'cp-1', key: 'imp-1/cp-1' }]);

  expect(source).toStrictEqual({
    checkpointPaths: [join(ctx.dataDir, 'imps', 'imp-1', 'checkpoints', 'cp-1', 'rootfs.ext4')],
    close: expect.toBeFunction(),
  });
});

test('it rejects the next move source open with the error a fault sets', async () => {
  const ctx = await setupTest();

  const faults = buildStubStorageFaults();
  const storage = faults.wrap(ctx.backend);

  faults.failOnce('openMoveSource', new Error('the disk is unreadable'));

  expect(storage.openMoveSource([])).rejects.toThrowWithMessage(Error, 'the disk is unreadable');
});

test('it fails only one move source open for each fault', async () => {
  const ctx = await setupTest();

  const faults = buildStubStorageFaults();
  const storage = faults.wrap(ctx.backend);

  faults.failOnce('openMoveSource', new Error('the disk is unreadable'));

  const failure = await storage.openMoveSource([]).then(
    () => null,
    (error: unknown) => error,
  );

  const source = await storage.openMoveSource([{ id: 'cp-1', key: 'imp-1/cp-1' }]);

  expect(failure).toMatchObject({ message: 'the disk is unreadable' });

  expect(source.checkpointPaths).toStrictEqual([
    join(ctx.dataDir, 'imps', 'imp-1', 'checkpoints', 'cp-1', 'rootfs.ext4'),
  ]);
});

test('it rejects the next move source close with the error a fault sets', async () => {
  const ctx = await setupTest();

  const faults = buildStubStorageFaults();
  const storage = faults.wrap(ctx.backend);

  faults.failOnce('closeMoveSource', new Error('the snapshot is busy'));

  const source = await storage.openMoveSource([]);

  expect(source.close()).rejects.toThrowWithMessage(Error, 'the snapshot is busy');
});

test('it fails only one move source close for each fault', async () => {
  const ctx = await setupTest();

  const faults = buildStubStorageFaults();
  const storage = faults.wrap(ctx.backend);

  faults.failOnce('closeMoveSource', new Error('the snapshot is busy'));

  const first = await storage.openMoveSource([]);
  const second = await storage.openMoveSource([]);

  const failure = await first.close().then(
    () => null,
    (error: unknown) => error,
  );

  expect(failure).toMatchObject({ message: 'the snapshot is busy' });

  await expect(second.close()).toResolve();
});

test("it leaves the wrapped backend's other calls as they are", async () => {
  const ctx = await setupTest();

  const storage = buildStubStorageFaults().wrap(ctx.backend);

  expect(storage.resolveImpPaths('imp-1')).toStrictEqual(ctx.backend.resolveImpPaths('imp-1'));
});
