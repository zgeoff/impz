import { expect, onTestFinished, spyOn, test } from 'bun:test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand } from '@impz/process-bun';
import { buildStubImageBuilder } from '@impz/testing/stand-in/images/build-stub-image-builder';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { updateEnv } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { runUploadedBuild } from '../test-utils/impd/run-uploaded-build';
import { createFilesTar } from '../test-utils/services/create-files-tar';
import { createStubDockerCli } from '../test-utils/services/create-stub-docker-cli';
import { createTreeTar } from '../test-utils/services/create-tree-tar';
import { startDiskSampler } from '../test-utils/vm/start-disk-sampler';
import { createXfsBackend } from '../vm/storage/create-xfs-backend';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const mount = process.env['IMP_TEST_SMALL_FS'] ?? '';

  const sampler = await startDiskSampler(mount);
  const directoryPath = await mkdtemp(join(tmpdir(), 'image-builds-'));
  const dataDir = await mkdtemp(join(mount, 'data-'));

  stack.defer(() => rm(directoryPath, { recursive: true, force: true }));
  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const docker = createStubDockerCli({ directory: directoryPath });

  updateEnv('PATH', docker.path);

  const admission: {
    readPendingBytes?: () => Promise<number>;
    heldBytes?: number;
  } = {};

  const storage = createXfsBackend({ run: runCommand, now: Date.now, dataDir });
  const rootToken = 'small-fs-root-token';

  const host = await startTestImpd(stack, {
    dataDir,
    rootToken,
    env: { IMP_DISK_RESERVE_GIB: '1' },
    boundaries: { readDiskSpace: storage.readUsage },
    createStorage: () => ({
      ...storage,
      renameArtifact: async (from, to) => {
        await storage.renameArtifact(from, to);

        sampler.markWritten();

        const readPendingBytes = admission.readPendingBytes;

        invariant(readPendingBytes, 'Image storage is wired before a build.');

        admission.heldBytes = await readPendingBytes();
      },
    }),
  });

  admission.readPendingBytes = async () => {
    const status = await host.diskBudget.readStatus();

    return status.pendingBytes;
  };

  const measureBuild = async (builder: ReturnType<typeof buildStubImageBuilder>['builders']) => {
    // a helper of impd's own would write its disk to the filesystem that the test measures
    spyOn(host.images, 'withBuilder').mockImplementation(builder.withBuilder);

    const context = join(directoryPath, 'context.tar');

    const contextBytes = await Bun.write(
      context,
      createFilesTar(directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
    );

    const trial = await sampler.measure(() =>
      runUploadedBuild(host, {
        token: rootToken,
        query: 'name=web',
        body: Bun.file(context),
        bodyBytes: contextBytes,
      }),
    );

    if (trial.outcome === 'built') {
      const image = await host.images.readImage('web');

      invariant(image, 'The build published its image.');

      expect(image.storageKey).not.toBe(image.id);
    }

    // the upload and its pinned copy hold as much as the context each
    const heldBytes =
      admission.heldBytes === undefined ? undefined : admission.heldBytes - 2 * contextBytes;

    return { ...trial, heldBytes };
  };

  return { directoryPath, sampler, reserveBytes: 1024 ** 3, measureBuild };
}

// These need the small real filesystem that IMP_TEST_SMALL_FS names, which CI mounts as a
// loop XFS, and skip without it.
test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it takes no more than its hold for a one-file image on a small filesystem',
  async () => {
    const ctx = await setupTest();

    const exported = createTreeTar(ctx.directoryPath, (tree) => {
      writeFileSync(join(tree, 'hello'), 'from the builder\n');
    });

    const chunks = Array.from({ length: Math.ceil(exported.byteLength / 1024 ** 2) }, (_, index) =>
      exported.subarray(index * 1024 ** 2, (index + 1) * 1024 ** 2),
    );

    const builder = buildStubImageBuilder({
      exported: chunks,
      repoDigest: `sha256:${'a'.repeat(64)}`,
    });

    const trial = await ctx.measureBuild(builder.builders);

    const hold = trial.heldBytes;

    invariant(hold !== undefined);

    expect(trial.outcome).toBe('built');
    expect(trial.settledBytes).toBeLessThanOrEqual(hold);
    expect(trial.lowestFree).toBeGreaterThanOrEqual(ctx.reserveBytes);
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it takes no more than its hold for many empty files on a small filesystem',
  async () => {
    const ctx = await setupTest();

    const exported = createTreeTar(ctx.directoryPath, (tree) => {
      for (let directoryIndex = 0; directoryIndex < 30; directoryIndex += 1) {
        mkdirSync(join(tree, `d${String(directoryIndex)}`));

        for (let index = 0; index < 1000; index += 1) {
          writeFileSync(join(tree, `d${String(directoryIndex)}`, `f${String(index)}`), '');
        }
      }
    });

    const chunks = Array.from({ length: Math.ceil(exported.byteLength / 1024 ** 2) }, (_, index) =>
      exported.subarray(index * 1024 ** 2, (index + 1) * 1024 ** 2),
    );

    const builder = buildStubImageBuilder({
      exported: chunks,
      repoDigest: `sha256:${'a'.repeat(64)}`,
    });

    const trial = await ctx.measureBuild(builder.builders);

    const hold = trial.heldBytes;

    invariant(hold !== undefined);

    expect(trial.outcome).toBe('built');
    expect(trial.settledBytes).toBeLessThanOrEqual(hold);
    expect(trial.lowestFree).toBeGreaterThanOrEqual(ctx.reserveBytes);
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it takes no more than its hold for a deep tree on a small filesystem',
  async () => {
    const ctx = await setupTest();

    const exported = createTreeTar(ctx.directoryPath, (tree) => {
      for (let chain = 0; chain < 300; chain += 1) {
        mkdirSync(join(tree, `c${String(chain)}`, ...Array.from({ length: 40 }, () => 'd')), {
          recursive: true,
        });
      }
    });

    const chunks = Array.from({ length: Math.ceil(exported.byteLength / 1024 ** 2) }, (_, index) =>
      exported.subarray(index * 1024 ** 2, (index + 1) * 1024 ** 2),
    );

    const builder = buildStubImageBuilder({
      exported: chunks,
      repoDigest: `sha256:${'a'.repeat(64)}`,
    });

    const trial = await ctx.measureBuild(builder.builders);

    const hold = trial.heldBytes;

    invariant(hold !== undefined);

    expect(trial.outcome).toBe('built');
    expect(trial.settledBytes).toBeLessThanOrEqual(hold);
    expect(trial.lowestFree).toBeGreaterThanOrEqual(ctx.reserveBytes);
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it takes no more than its hold for a sparse file stored in full on a small filesystem',
  async () => {
    const ctx = await setupTest();

    const exported = createTreeTar(ctx.directoryPath, (tree) => {
      const file = join(tree, 'sparse');

      writeFileSync(file, 'x'.repeat(1024 ** 2));

      Bun.spawnSync(['truncate', '-s', String(400 * 1024 ** 2), file]);
    });

    const chunks = Array.from({ length: Math.ceil(exported.byteLength / 1024 ** 2) }, (_, index) =>
      exported.subarray(index * 1024 ** 2, (index + 1) * 1024 ** 2),
    );

    const builder = buildStubImageBuilder({
      exported: chunks,
      repoDigest: `sha256:${'a'.repeat(64)}`,
    });

    const trial = await ctx.measureBuild(builder.builders);

    const hold = trial.heldBytes;

    invariant(hold !== undefined);

    expect(trial.outcome).toBe('built');
    expect(trial.settledBytes).toBeLessThanOrEqual(hold);
    expect(trial.lowestFree).toBeGreaterThanOrEqual(ctx.reserveBytes);
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it takes no more than its hold for a sparse file in a GNU sparse member on a small filesystem',
  async () => {
    const ctx = await setupTest();

    const exported = createTreeTar(
      ctx.directoryPath,
      (tree) => {
        const file = join(tree, 'sparse');

        writeFileSync(file, 'x'.repeat(1024 ** 2));

        Bun.spawnSync(['truncate', '-s', String(400 * 1024 ** 2), file]);
      },
      ['--sparse'],
    );

    const chunks = Array.from({ length: Math.ceil(exported.byteLength / 1024 ** 2) }, (_, index) =>
      exported.subarray(index * 1024 ** 2, (index + 1) * 1024 ** 2),
    );

    const builder = buildStubImageBuilder({
      exported: chunks,
      repoDigest: `sha256:${'a'.repeat(64)}`,
    });

    const trial = await ctx.measureBuild(builder.builders);

    const hold = trial.heldBytes;

    invariant(hold !== undefined);

    expect(trial.outcome).toBe('built');
    expect(trial.settledBytes).toBeLessThanOrEqual(hold);
    expect(trial.lowestFree).toBeGreaterThanOrEqual(ctx.reserveBytes);
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it takes no more than its hold for random data on a small filesystem',
  async () => {
    const ctx = await setupTest();

    const exported = createTreeTar(ctx.directoryPath, (tree) => {
      for (let index = 0; index < 3200; index += 1) {
        writeFileSync(
          join(tree, `r${String(index)}`),
          crypto.getRandomValues(new Uint8Array(64 * 1024)),
        );
      }
    });

    const chunks = Array.from({ length: Math.ceil(exported.byteLength / 1024 ** 2) }, (_, index) =>
      exported.subarray(index * 1024 ** 2, (index + 1) * 1024 ** 2),
    );

    const builder = buildStubImageBuilder({
      exported: chunks,
      repoDigest: `sha256:${'a'.repeat(64)}`,
    });

    const trial = await ctx.measureBuild(builder.builders);

    const hold = trial.heldBytes;

    invariant(hold !== undefined);

    expect(trial.outcome).toBe('built');
    expect(trial.settledBytes).toBeLessThanOrEqual(hold);
    expect(trial.lowestFree).toBeGreaterThanOrEqual(ctx.reserveBytes);
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it holds the rootfs journal on a small filesystem',
  async () => {
    const ctx = await setupTest();

    const exported = createTreeTar(ctx.directoryPath, (tree) => {
      for (let index = 0; index < 253; index += 1) {
        writeFileSync(
          join(tree, `r${String(index)}`),
          crypto.getRandomValues(new Uint8Array(1024 ** 2)),
        );
      }
    });

    const chunks = Array.from({ length: Math.ceil(exported.byteLength / 1024 ** 2) }, (_, index) =>
      exported.subarray(index * 1024 ** 2, (index + 1) * 1024 ** 2),
    );

    const builder = buildStubImageBuilder({
      exported: chunks,
      repoDigest: `sha256:${'a'.repeat(64)}`,
    });

    invariant(2 * exported.byteLength > 500 * 1024 ** 2);
    invariant(2 * exported.byteLength < 512 * 1024 ** 2);

    const trial = await ctx.measureBuild(builder.builders);

    const hold = trial.heldBytes;

    invariant(hold !== undefined);

    expect(trial.outcome).toBe('built');
    expect(trial.settledBytes).toBeLessThanOrEqual(hold);
    expect(trial.lowestFree).toBeGreaterThanOrEqual(ctx.reserveBytes);
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it refuses a file bigger than the room on a nearly full small filesystem before the reserve',
  async () => {
    const ctx = await setupTest();

    const exported = createTreeTar(ctx.directoryPath, (tree) => {
      Bun.spawnSync(['truncate', '-s', String(500 * 1024 ** 2), join(tree, 'big')]);
    });

    await ctx.sampler.fill(300 * 1024 ** 2, ctx.reserveBytes);

    const chunks = Array.from({ length: Math.ceil(exported.byteLength / 1024 ** 2) }, (_, index) =>
      exported.subarray(index * 1024 ** 2, (index + 1) * 1024 ** 2),
    );

    const builder = buildStubImageBuilder({
      exported: chunks,
      repoDigest: `sha256:${'a'.repeat(64)}`,
    });

    const trial = await ctx.measureBuild(builder.builders);

    expect(trial.outcome).toBe('DISK_FULL');
    expect(trial.peakBytes).toBeLessThanOrEqual(300 * 1024 ** 2);
    expect(trial.lowestFree).toBeGreaterThanOrEqual(ctx.reserveBytes);
  },
);

test.skipIf(process.env['IMP_TEST_SMALL_FS'] === undefined)(
  'it refuses files bigger than the room on a nearly full small filesystem before the reserve',
  async () => {
    const ctx = await setupTest();

    const exported = createTreeTar(ctx.directoryPath, (tree) => {
      for (let index = 0; index < 150; index += 1) {
        writeFileSync(
          join(tree, `r${String(index)}`),
          crypto.getRandomValues(new Uint8Array(1024 ** 2)),
        );
      }
    });

    await ctx.sampler.fill(300 * 1024 ** 2, ctx.reserveBytes);

    const chunks = Array.from({ length: Math.ceil(exported.byteLength / 1024 ** 2) }, (_, index) =>
      exported.subarray(index * 1024 ** 2, (index + 1) * 1024 ** 2),
    );

    const builder = buildStubImageBuilder({
      exported: chunks,
      repoDigest: `sha256:${'a'.repeat(64)}`,
    });

    const trial = await ctx.measureBuild(builder.builders);

    expect(trial.outcome).toBe('DISK_FULL');
    expect(trial.peakBytes).toBeLessThanOrEqual(300 * 1024 ** 2);
    expect(trial.lowestFree).toBeGreaterThanOrEqual(ctx.reserveBytes);
  },
);
