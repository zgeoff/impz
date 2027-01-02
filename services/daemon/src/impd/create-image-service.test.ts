import { expect, mock, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { copyFile, cp, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { runCommand, runStreamed } from '@impz/process-bun';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import { buildStubImageBuilder } from '@impz/testing/stand-in/images/build-stub-image-builder';
import { openDatabaseFile } from '@impz/testing/stand-in/platform/open-database-file';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import type { TestImpd } from '@impz/testing/stand-in/start-test-impd';
import { TEST_TOKEN } from '@impz/testing/test-token';
import { hookSQLiteStatements } from '@zgeoff/mcp-auth/testing';
import { toSettledResult, toTagged } from '@zgeoff/std';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import invariant from 'tiny-invariant';
import type { LiveGuard } from '../api/types';
import { loadConfig } from '../config';
import { buildArtifactManifest } from '../core/files/artifacts/build-artifact-manifest';
import { readArtifact } from '../core/files/artifacts/read-artifact';
import { runPartHashes } from '../core/files/artifacts/run-part-hashes';
import { writeArtifactHold } from '../core/files/artifacts/write-artifact-hold';
import { createDiskBudget } from '../core/files/disk-budget';
import { isRefused } from '../core/tables/refused';
import type { FilesID } from '../core/tables/types';
import { readHostGuestArch } from '../platform/arch/read-host-guest-arch';
import { writeConsistentCopy } from '../platform/db/write-database-copy';
import { startRealTimer } from '../platform/process/start-real-timer';
import { readLiveCredential } from '../services/access/auth/read-live-credential';
import { BUILDER_IMAGE } from '../services/images/constants';
import { createImageHolds } from '../services/images/create-image-holds';
import { buildLimitRefusal } from '../services/images/rootfs/build-limit-refusal';
import { createTarStarter } from '../services/images/rootfs/create-tar-starter';
import { buildMockNewImp } from '../test-utils/core/build-mock-new-imp';
import { createTestImageBuilds } from '../test-utils/impd/create-test-image-builds';
import { runUploadedBuild } from '../test-utils/impd/run-uploaded-build';
import { buildQueryGate } from '../test-utils/platform/build-query-gate';
import { buildStatementLog } from '../test-utils/platform/build-statement-log';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import { createImp } from '../test-utils/platform/create-imp';
import { removeImp } from '../test-utils/platform/remove-imp';
import { seedImageAlias } from '../test-utils/platform/seed-image-alias';
import { seedImageLastUsed } from '../test-utils/platform/seed-image-last-used';
import { seedRemovedImageAliases } from '../test-utils/platform/seed-removed-image-aliases';
import { buildIdleBuilders } from '../test-utils/services/build-idle-builders';
import { buildMockNewImage } from '../test-utils/services/build-mock-new-image';
import { buildMockPrincipal } from '../test-utils/services/build-mock-principal';
import { buildMockTokenRecord } from '../test-utils/services/build-mock-token-record';
import { createFilesTar } from '../test-utils/services/create-files-tar';
import { createStubOciFetch } from '../test-utils/services/create-stub-oci-fetch';
import { listTokenRecords } from '../test-utils/services/list-token-records';
import { removeTokenRecord } from '../test-utils/services/remove-token-record';
import { writeTokenRecord } from '../test-utils/services/write-token-record';
import { buildStubStoragePressure } from '../test-utils/vm/build-stub-storage-pressure';
import { buildStubZfsStorage } from '../test-utils/vm/build-stub-zfs-storage';
import { createImageArtifactDeps } from '../test-utils/vm/create-image-artifact-deps';
import { readArtifacts } from '../test-utils/vm/read-artifacts';
import { readStoredArtifactKeys } from '../test-utils/vm/read-stored-artifact-keys';
import { runArtifactRetention } from '../test-utils/vm/run-artifact-retention';
import { buildImageTarsDir } from '../vm/storage/build-imp-paths';
import { countTreeBytes } from '../vm/storage/count-tree-bytes';
import { createXfsBackend } from '../vm/storage/create-xfs-backend';
import { listFilesUnder } from '../vm/storage/probe-holding-files';
import { buildImageHoldDeps } from './build-image-hold-deps';
import { buildImpdLog } from './build-impd-log';
import { createImageService } from './create-image-service';
import { createImage, listImages, readImageArtifact, readImageByName } from './images/create-image';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'image-service-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const db = await openMigratedCopy(Date.now);

  stack.defer(() => db.destroy());

  const diskBudget = createDiskBudget({
    storage: { readUsage: () => Promise.resolve({ usedBytes: 0, availableBytes: 1024 ** 4 }) },
    reserveBytes: null,
  });

  const storage = createXfsBackend({ run: runCommand, now: Date.now, dataDir });
  const artifactDeps = createImageArtifactDeps({ db, storage, now: () => 5000 });

  const images = createTestImageBuilds({
    ...artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: dataDir }),
    db,
    storage,
    diskBudget,
    createBuilders: buildIdleBuilders,
    clock: { now: () => 5000 },
  });

  const readLastUses = async () => {
    const rows = await db
      .selectFrom('image_file_metadata')
      .innerJoin('file_holds', 'file_holds.artifact_id', 'image_file_metadata.files_id')
      .select(['file_holds.label as name', 'image_file_metadata.last_used_at as lastUsedAt'])
      .where('file_holds.holder', '=', 'images')
      .orderBy('file_holds.label')
      .execute();

    return rows;
  };

  const createImagesUnderPressure = (
    overrides: Partial<Parameters<typeof createTestImageBuilds>[0]> = {},
  ) =>
    createTestImageBuilds({
      ...artifactDeps,
      runCommand,
      startTar: createTarStarter(Bun.spawn),
      startTimer: startRealTimer,
      countTreeBytes,
      runStreamed,
      config: loadConfig({
        IMP_DATA_DIR: dataDir,
        IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
        IMP_IMAGE_EVICT_LOW_PERCENT: '60',
      }),
      db,
      storage: { ...storage, ...buildStubStoragePressure({ usedBytes: 85, availableBytes: 15 }) },
      diskBudget,
      createBuilders: buildIdleBuilders,
      clock: { now: () => 7_200_000 },
      ...overrides,
    });

  const startImageHost = async (options: Parameters<typeof startTestImpd>[1] = {}) => {
    const host = await startTestImpd(stack, {
      ...options,
      env: {
        IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
        IMP_IMAGE_EVICT_LOW_PERCENT: '60',
        ...options.env,
      },
      boundaries: {
        ...options.boundaries,
        runCommand: async (argv, settings) => {
          const [command, action, source, target] = argv;

          if (command === 'mount' && action === '--bind') {
            invariant(source !== undefined && target !== undefined);

            await cp(source, target, { recursive: true });

            return { exitCode: 0, stdout: '', stderr: '' };
          }

          if (command === 'mount' || command === 'umount') {
            return { exitCode: 0, stdout: '', stderr: '' };
          }

          return runCommand(argv, settings);
        },
      },
    });

    const imageHolds = host.impd.imagePublishing;

    const writeImageFiles = async (id: FilesID, bytes: string) => {
      const created = await host.impd.files.createFiles(
        { id, kind: 'image', hold: imageHolds.newHold, roomBytes: 4096 },
        async (paths) => {
          await Bun.write(paths.disk, bytes);
        },
      );

      invariant(created.kind === 'image', 'The image files were written.');
    };

    // moves the name `web` to new files, as a pull or a build does
    const publishWeb = async (id: FilesID) => {
      await writeImageFiles(id, `disk of ${id}`);

      await imageHolds.publishImage(id, {
        name: 'web',
        ref: 'registry.example/web:v1',
        digest: `sha256:${id}`,
        arch: readHostGuestArch(),
        check: () => Promise.resolve(null),
      });
    };

    return { host, imageHolds, writeImageFiles, publishWeb, stack };
  };

  return {
    dataDir,
    db,
    readLastUses,
    storage,
    diskBudget,
    artifactDeps,
    images,
    createImagesUnderPressure,
    startImageHost,
  };
}

test.each(['--help', '-v/:/host', 'ubuntu --privileged', ''])(
  '#addImage refuses %p, which docker could read as a flag',
  async (ref) => {
    const ctx = await setupTest();

    const images = createImageService({
      ...ctx.artifactDeps,
      runCommand,
      startTar: createTarStarter(Bun.spawn),
      startTimer: startRealTimer,
      countTreeBytes,
      runStreamed,
      config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
      db: ctx.db,
      storage: ctx.storage,
      diskBudget: ctx.diskBudget,
      createBuilders: buildIdleBuilders,
    });

    const adding = images.addImage(ref, 'x');

    await expect(adding).resolves.toMatchObject({
      code: 'BAD_REQUEST',
      message: `invalid image reference ${JSON.stringify(ref)}`,
    });
  },
);

test('#ensureBuilderImage leaves no work directory behind when the export fails', async () => {
  const ctx = await setupTest();

  const config = loadConfig({ IMP_DATA_DIR: ctx.dataDir });

  const ociFetch = createStubOciFetch({
    directory: ctx.dataDir,
    images: [{ ref: config.build.image, digest: `sha256:${'c'.repeat(64)}` }],
  });

  updateEnv('PATH', ociFetch.path);

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  const ensuring = images.ensureBuilderImage();

  await expect(ensuring).resolves.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: expect.stringContaining('MANIFEST_UNKNOWN'),
  });

  expect(readStoredArtifactKeys(ctx.dataDir)).toStrictEqual([]);
});

test('#ensureBuilderImage records the architecture of the platform manifest it pulled', async () => {
  const ctx = await setupTest();

  const config = loadConfig({ IMP_DATA_DIR: ctx.dataDir });

  const ociFetch = createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'d'.repeat(64)}`,
        architecture: { x86_64: 'amd64', arm64: 'arm64' }[config.guestArch],
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
      },
    ],
  });

  updateEnv('PATH', ociFetch.path);

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await images.ensureBuilderImage();

  const builder = await readImageByName(ctx.db, BUILDER_IMAGE);

  expect(builder).toMatchObject({
    digest: `sha256:${'d'.repeat(64)}`,
    arch: config.guestArch,
  });
});

test('#ensureBuilderImage exports the platform manifest whose config it read', async () => {
  const ctx = await setupTest();

  const config = loadConfig({ IMP_DATA_DIR: ctx.dataDir });
  const [repository] = config.build.image.split('@');

  const ociFetch = createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'d'.repeat(64)}`,
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
      },
    ],
  });

  updateEnv('PATH', ociFetch.path);

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await images.ensureBuilderImage();

  expect(ociFetch.readCalls()).toStrictEqual([
    `config ${config.build.image}`,
    `export ${repository}@sha256:${'d'.repeat(64)}`,
  ]);
});

test('#ensureBuilderImage refuses a builder image of an architecture impd does not boot', async () => {
  const ctx = await setupTest();

  const config = loadConfig({ IMP_DATA_DIR: ctx.dataDir });

  const ociFetch = createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'d'.repeat(64)}`,
        architecture: '386',
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
      },
    ],
  });

  updateEnv('PATH', ociFetch.path);

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  const ensuring = images.ensureBuilderImage();

  await expect(ensuring).resolves.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: expect.stringContaining(
      `the builder image ${config.build.image} is for 386, which impd does not boot`,
    ),
  });

  const builder = await readImageByName(ctx.db, BUILDER_IMAGE);

  expect(builder).toBeUndefined();
});

test('#ensureBuilderImage refuses a builder image of another architecture than the hosts, naming both', async () => {
  const ctx = await setupTest();

  const config = loadConfig({ IMP_DATA_DIR: ctx.dataDir });
  const foreign = { x86_64: 'arm64', arm64: 'amd64' }[config.guestArch];
  const foreignName = { x86_64: 'arm64', arm64: 'x86_64' }[config.guestArch];

  const ociFetch = createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'d'.repeat(64)}`,
        architecture: foreign,
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
      },
    ],
  });

  updateEnv('PATH', ociFetch.path);

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  const ensuring = images.ensureBuilderImage();

  await expect(ensuring).resolves.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: expect.stringContaining(
      `the builder image ${config.build.image} is for ${foreignName}, and this host boots ${config.guestArch} guests`,
    ),
  });

  const builder = await readImageByName(ctx.db, BUILDER_IMAGE);

  expect(builder).toBeUndefined();
});

test('#ensureBuilderImage fails with the error of the given export runner and publishes nothing', async () => {
  const ctx = await setupTest();

  const config = loadConfig({ IMP_DATA_DIR: ctx.dataDir });

  const ociFetch = createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'c'.repeat(64)}`,
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
      },
    ],
  });

  updateEnv('PATH', ociFetch.path);

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    config,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
    runStreamed: () => Promise.reject(new Error('the registry hung up')),
  });

  await expect(images.ensureBuilderImage()).resolves.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: expect.toEndWith(': the registry hung up'),
  });

  const builder = await readImageByName(ctx.db, BUILDER_IMAGE);
  const disk = await ctx.diskBudget.readStatus();

  expect(builder).toBeUndefined();
  expect(readStoredArtifactKeys(ctx.dataDir)).toStrictEqual([]);
  expect(disk.pendingBytes).toBe(0);
});

test('#ensureBuilderImage reads the builder config through the given command runner', async () => {
  const ctx = await setupTest();

  const config = loadConfig({ IMP_DATA_DIR: ctx.dataDir });

  const run = mock(() =>
    Promise.resolve({ exitCode: 1, stdout: '', stderr: 'oci-fetch: the mirror is offline' }),
  );

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand: run,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await expect(images.ensureBuilderImage()).resolves.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: expect.toEndWith(': oci-fetch: the mirror is offline'),
  });

  const builder = await readImageByName(ctx.db, BUILDER_IMAGE);

  expect(run).toHaveBeenCalledExactlyOnceWith(['oci-fetch', 'config', config.build.image], {
    signal: expect.any(AbortSignal),
  });

  expect(builder).toBeUndefined();
});

test('#ensureBuilderImage ends an export that sends nothing on the given timer', async () => {
  const ctx = await setupTest();

  const config = loadConfig({ IMP_DATA_DIR: ctx.dataDir });

  const ociFetch = createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'c'.repeat(64)}`,
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
        export: 'stall',
      },
    ],
  });

  updateEnv('PATH', ociFetch.path);

  const timers = createFakeClock();

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: timers.schedule,
    countTreeBytes,
    runStreamed,
    config,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  const ensuring = images.ensureBuilderImage();

  await waitFor(() => {
    expect(ociFetch.readStalledPIDs()).toHaveLength(1);
  });

  fireNextTimer(timers);

  await expect(ensuring).resolves.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: expect.toEndWith(
      `: oci-fetch export ${config.build.image.split('@')[0]}@sha256:${'c'.repeat(64)} sent nothing in 120 s`,
    ),
  });
});

test('#ensureBuilderImage unpacks the export through the given tar starter', async () => {
  const ctx = await setupTest();

  const config = loadConfig({ IMP_DATA_DIR: ctx.dataDir });

  const ociFetch = createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'c'.repeat(64)}`,
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
      },
    ],
  });

  updateEnv('PATH', ociFetch.path);

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: () => {
      throw new Error('tar is not installed');
    },
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await expect(images.ensureBuilderImage()).resolves.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: expect.toEndWith(': tar is not installed'),
  });

  const builder = await readImageByName(ctx.db, BUILDER_IMAGE);

  expect(builder).toBeUndefined();
  expect(readStoredArtifactKeys(ctx.dataDir)).toStrictEqual([]);
});

test('#ensureBuilderImage refuses an export over IMP_BUILD_IMAGE_MAX_MIB and publishes nothing', async () => {
  const ctx = await setupTest();

  const config = loadConfig({ IMP_DATA_DIR: ctx.dataDir, IMP_BUILD_IMAGE_MAX_MIB: '1' });

  const ociFetch = createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'c'.repeat(64)}`,
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'x'.repeat(2 * 1024 ** 2) }),
      },
    ],
  });

  updateEnv('PATH', ociFetch.path);

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await expect(images.ensureBuilderImage()).resolves.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: expect.toEndWith(
      ": the built image's filesystem is over 1 MiB (IMP_BUILD_IMAGE_MAX_MIB)",
    ),
  });

  const builder = await readImageByName(ctx.db, BUILDER_IMAGE);
  const disk = await ctx.diskBudget.readStatus();

  expect(builder).toBeUndefined();
  expect(readStoredArtifactKeys(ctx.dataDir)).toStrictEqual([]);
  expect(disk.pendingBytes).toBe(0);
});

test('#ensureBuilderImage refuses an export over IMP_BUILD_IMAGE_MAX_FILES and publishes nothing', async () => {
  const ctx = await setupTest();

  const config = loadConfig({ IMP_DATA_DIR: ctx.dataDir, IMP_BUILD_IMAGE_MAX_FILES: '2' });

  const ociFetch = createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'c'.repeat(64)}`,
        exportTar: createFilesTar(ctx.dataDir, { one: '1\n', two: '2\n', three: '3\n' }),
      },
    ],
  });

  updateEnv('PATH', ociFetch.path);

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await expect(images.ensureBuilderImage()).resolves.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: expect.toEndWith(
      ": the built image's filesystem is over 2 files (IMP_BUILD_IMAGE_MAX_FILES)",
    ),
  });

  const builder = await readImageByName(ctx.db, BUILDER_IMAGE);
  const disk = await ctx.diskBudget.readStatus();

  expect(builder).toBeUndefined();
  expect(readStoredArtifactKeys(ctx.dataDir)).toStrictEqual([]);
  expect(disk.pendingBytes).toBe(0);
});

test('#addImage refuses the name imp-builder, which is impd’s', async () => {
  const ctx = await setupTest();

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  const adding = images.addImage('busybox:latest', BUILDER_IMAGE);

  await expect(adding).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message: `the image name ${BUILDER_IMAGE} is impd's, for its image builders; pick another`,
  });
});

test('#runContextBuild refuses the name imp-builder, which is impd’s', async () => {
  const ctx = await setupTest();

  const tarPath = join(ctx.dataDir, 'context.tar');

  await Bun.write(tarPath, createFilesTar(ctx.dataDir, { Dockerfile: 'FROM scratch\n' }));

  const building = ctx.images.runContextBuild(tarPath, BUILDER_IMAGE, undefined, {
    signal: new AbortController().signal,
  });

  await expect(building).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: `the image name ${BUILDER_IMAGE} is impd's, for its image builders; pick another`,
  });
});

test('#runImageBuild refuses a context that is not on the impd host', async () => {
  const ctx = await setupTest();

  const building = ctx.images.runImageBuild(join(ctx.dataDir, 'no-such-dir'), 'x');

  await expect(building).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringContaining('does not exist on the impd host'),
  });
});

test('#runImageBuild refuses a context on the impd host with no Dockerfile', async () => {
  const ctx = await setupTest();

  const building = ctx.images.runImageBuild(ctx.dataDir, 'x');

  await expect(building).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringContaining('there is no Dockerfile'),
  });
});

test('#runImageBuild refuses a context over IMP_BUILD_CONTEXT_MAX_MIB before it is sent', async () => {
  const ctx = await setupTest();

  const contextDir = join(ctx.dataDir, 'context');

  mkdirSync(contextDir);
  writeFileSync(join(contextDir, 'Dockerfile'), 'FROM scratch\n');
  writeFileSync(join(contextDir, 'big'), new Uint8Array(2 * 1024 ** 2));

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir, IMP_BUILD_CONTEXT_MAX_MIB: '1' }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  const building = images.runImageBuild(contextDir, 'x');

  await expect(building).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringContaining('over the limit of 1 MiB (IMP_BUILD_CONTEXT_MAX_MIB)'),
  });
});

test('#runImageBuild refuses a Dockerfile image that is not an image reference', async () => {
  const ctx = await setupTest();

  const contextDir = join(ctx.dataDir, 'context');
  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'a'.repeat(64)}` });

  mkdirSync(contextDir);
  writeFileSync(join(contextDir, 'Dockerfile'), 'FROM a..b\n');

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: () => builder.builders,
  });

  const building = images.runImageBuild(contextDir, 'x');

  await expect(building).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'FROM "a..b" is not an image reference',
  });
});

test('#runImageBuild answers BAD_REQUEST when the pinned Dockerfile does not parse back', async () => {
  const ctx = await setupTest();

  const contextDir = join(ctx.dataDir, 'context');

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'a'.repeat(64)} AS evil`,
  });

  mkdirSync(contextDir);
  writeFileSync(join(contextDir, 'Dockerfile'), 'FROM busybox:1\n');

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: () => builder.builders,
  });

  const building = images.runImageBuild(contextDir, 'x');

  await expect(building).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'the Dockerfile: impd could not pin the images this Dockerfile names',
  });
});

test('#resolveImage records the lookup as a use of the image', async () => {
  const ctx = await setupTest();

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
    clock: { now: () => Date.parse('2030-01-01T00:00:00Z') },
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-0a1b2c3' }));

  await images.resolveImage('web-0a1b2c3');

  const uses = await ctx.readLastUses();

  expect(uses[0]?.lastUsedAt).toBe(Date.parse('2030-01-01T00:00:00Z'));
});

test('#resolveCallerImage reads the image an alias names, and records no use', async () => {
  const ctx = await setupTest();

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
    clock: { now: () => Date.parse('2030-01-01T00:00:00Z') },
  });

  const image = await createImage(ctx.db, buildMockNewImage({ name: 'web-0a1b2c3' }));

  await images.updateImageAlias('web', 'web-0a1b2c3', true);

  const before = await ctx.readLastUses();
  const resolved = await images.resolveCallerImage('web');

  expect(resolved).toStrictEqual(image);

  const after = await ctx.readLastUses();

  expect(after).toStrictEqual(before);
});

test('#addImage evicts an old image under storage pressure, even when the add fails', async () => {
  const ctx = await setupTest();

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({
      IMP_DATA_DIR: ctx.dataDir,
      IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
      IMP_IMAGE_EVICT_LOW_PERCENT: '60',
    }),
    db: ctx.db,
    storage: {
      ...ctx.storage,
      readUsage: () => Promise.resolve({ usedBytes: 90, availableBytes: 10 }),
    },
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-1111111', digest: 'sha256:1' }));
  await seedImageLastUsed(ctx, { atMs: 0 });

  await expect(images.addImage('--help', 'x')).resolves.toMatchObject({ code: 'BAD_REQUEST' });

  const remaining = await listImages(ctx.db);

  expect(remaining).toStrictEqual([]);
});

test('#runImageBuild evicts an old image under storage pressure, even when the build fails', async () => {
  const ctx = await setupTest();

  const contextDir = join(ctx.dataDir, 'context');

  mkdirSync(contextDir);
  writeFileSync(join(contextDir, 'Dockerfile'), 'FROM scratch\n');

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({
      IMP_DATA_DIR: ctx.dataDir,
      IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
      IMP_IMAGE_EVICT_LOW_PERCENT: '60',
    }),
    db: ctx.db,
    storage: {
      ...ctx.storage,
      readUsage: () => Promise.resolve({ usedBytes: 90, availableBytes: 10 }),
    },
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-1111111', digest: 'sha256:1' }));
  await seedImageLastUsed(ctx, { atMs: 0 });

  await expect(images.runImageBuild(contextDir, 'x')).rejects.toThrow(
    'this test has no builder for x',
  );

  const remaining = await listImages(ctx.db);

  expect(remaining).toStrictEqual([]);
});

test('#runContextBuild evicts an old image under storage pressure, even when the build fails', async () => {
  const ctx = await setupTest();

  const tarPath = join(ctx.dataDir, 'context.tar');

  await Bun.write(tarPath, createFilesTar(ctx.dataDir, { Dockerfile: 'FROM scratch\n' }));

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({
      IMP_DATA_DIR: ctx.dataDir,
      IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
      IMP_IMAGE_EVICT_LOW_PERCENT: '60',
    }),
    db: ctx.db,
    storage: {
      ...ctx.storage,
      readUsage: () => Promise.resolve({ usedBytes: 90, availableBytes: 10 }),
    },
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-1111111', digest: 'sha256:1' }));
  await seedImageLastUsed(ctx, { atMs: 0 });

  await expect(
    images.runContextBuild(tarPath, 'x', undefined, {
      signal: new AbortController().signal,
    }),
  ).rejects.toThrow('this test has no builder for x');

  const remaining = await listImages(ctx.db);

  expect(remaining).toStrictEqual([]);
});

test('#updateImagePin answers NOT_FOUND for a name no image has', async () => {
  const ctx = await setupTest();

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await expect(
    images.updateImagePin('missing', { isPinned: true, subject: 'tester' }, null),
  ).resolves.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('#updateImagePin answers NOT_FOUND to a prefix for a name no image has', async () => {
  const ctx = await setupTest();

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await expect(
    images.updateImagePin('missing', { isPinned: true, subject: 'tester' }, 'ghcr.io/acme/'),
  ).resolves.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('#updateImagePin refuses a prefix the pin of an image whose ref does not start with it', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'acme-x', ref: 'docker.io/acme/x:1' }));

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await expect(
    images.updateImagePin('acme-x', { isPinned: true, subject: 'tester' }, 'ghcr.io/acme/'),
  ).resolves.toMatchObject({
    code: 'FORBIDDEN',
    message: 'image acme-x has a ref that does not start with ghcr.io/acme/',
  });

  const stored = await readImageByName(ctx.db, 'acme-x');

  expect(stored?.isPinned).toBeFalse();
});

test('#resolveImage keeps an old image that an eviction reaches while the lookup reads it', async () => {
  const ctx = await setupTest();

  const gate = buildQueryGate('web-1111111');

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({
      IMP_DATA_DIR: ctx.dataDir,
      IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
      IMP_IMAGE_EVICT_LOW_PERCENT: '60',
    }),
    db: gate.wrap(ctx.db),
    storage: {
      ...ctx.storage,
      readUsage: () => Promise.resolve({ usedBytes: 90, availableBytes: 10 }),
    },
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-1111111', digest: 'sha256:1' }));
  await seedImageLastUsed(ctx, { name: 'web-1111111', atMs: Date.parse('2026-08-01T00:00:00Z') });

  gate.arm();

  const resolving = images.resolveImage('web-1111111');

  await gate.reached;

  await images.runImageEviction();

  gate.release();

  const image = await resolving;
  const remaining = await listImages(ctx.db);

  expect(image).toMatchObject({ name: 'web-1111111' });
  expect(remaining.map((kept) => kept.name)).toStrictEqual(['web-1111111']);
});

test.each([
  { relationship: 'holds', holdPrefixes: ['imp:'] as const },
  { relationship: 'names without holding', holdPrefixes: [] as const },
])(
  '#runImageEviction keeps an image an imp $relationship and removes an unused image',
  async (row) => {
    const ctx = await setupTest();

    const images = ctx.createImagesUnderPressure();

    await Bun.write(join(ctx.dataDir, 'images', 'aaaa', 'rootfs.ext4'), 'held disk');
    await Bun.write(join(ctx.dataDir, 'images', 'bbbb', 'rootfs.ext4'), 'unused disk');

    const held = await createImage(
      ctx.db,
      buildMockNewImage({ name: 'web', digest: 'sha256:aaaa' }),
    );

    const unused = await createImage(
      ctx.db,
      buildMockNewImage({ name: 'old', digest: 'sha256:bbbb' }),
    );

    const imp = await createImp(
      ctx.db,
      buildMockNewImp({ imageName: held.name, imageArtifactId: held.id }),
    );

    await Promise.all(
      row.holdPrefixes.map((prefix) =>
        ctx.artifactDeps.findArtifacts().holdArtifact(held.id, { holder: `${prefix}${imp.id}` }),
      ),
    );

    await seedImageLastUsed(ctx, { name: held.name, atMs: 0 });
    await seedImageLastUsed(ctx, { name: unused.name, atMs: 1000 });

    const heldDisk = await ctx.storage.openPart(held.storageKey, 'disk');
    const unusedDisk = await ctx.storage.openPart(unused.storageKey, 'disk');

    await images.runImageEviction();

    const remaining = await listImages(ctx.db);

    expect({
      names: remaining.map((image) => image.name),
      heldDiskExists: existsSync(heldDisk),
      unusedDiskExists: existsSync(unusedDisk),
    }).toStrictEqual({ names: [held.name], heldDiskExists: true, unusedDiskExists: false });
  },
);

test('#runImageEviction keeps an image named by an imp after it was picked', async () => {
  const ctx = await setupTest();

  await Bun.write(join(ctx.dataDir, 'images', 'aaaa', 'rootfs.ext4'), 'disk');

  const image = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'web', digest: 'sha256:aaaa' }),
  );

  await seedImageLastUsed(ctx, { name: image.name, atMs: 0 });

  // holds the pass once it has read the images that imps name, before it drops the one it picked
  const gate = buildQueryGate('image_name');
  const images = ctx.createImagesUnderPressure({ db: gate.wrap(ctx.db) });

  gate.arm();

  const eviction = images.runImageEviction();

  await gate.reached;
  await createImp(ctx.db, buildMockNewImp({ imageName: image.name, imageArtifactId: null }));

  gate.release();

  await eviction;

  const path = await ctx.storage.openPart(image.storageKey, 'disk');
  const named = await images.readImage('web');

  expect({ id: named?.id, bytes: await Bun.file(path).text() }).toStrictEqual({
    id: image.id,
    bytes: 'disk',
  });
});

test('#runImageEviction keeps an image for an hour after its last imp disappeared during the pass', async () => {
  const ctx = await setupTest();

  await Bun.write(join(ctx.dataDir, 'images', 'aaaa', 'rootfs.ext4'), 'formerly used');
  await Bun.write(join(ctx.dataDir, 'images', 'bbbb', 'rootfs.ext4'), 'unused');

  const web = await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:aaaa' }));

  const unused = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'old', digest: 'sha256:bbbb' }),
  );

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: web.name, imageArtifactId: null }),
  );

  await seedImageLastUsed(ctx, { name: web.name, atMs: 0 });
  await seedImageLastUsed(ctx, { name: unused.name, atMs: 1000 });

  const images = ctx.createImagesUnderPressure({
    readRetention: () => async () => {
      await removeImp(ctx.db, imp.id);

      await ctx.artifactDeps.readRetention()();
    },
  });

  await images.runImageEviction();

  const remaining = await images.listImages();

  expect(remaining.map((image) => image.name)).toStrictEqual(['web']);
});

test('#runImageEviction retries a candidate after a late imp that named it disappears', async () => {
  const ctx = await setupTest();

  await Bun.write(join(ctx.dataDir, 'images', 'aaaa', 'rootfs.ext4'), 'web disk');
  await Bun.write(join(ctx.dataDir, 'images', 'bbbb', 'rootfs.ext4'), 'unused disk');

  const web = await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:aaaa' }));

  const unused = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'old', digest: 'sha256:bbbb' }),
  );

  const lateImpID = Bun.randomUUIDv7();

  await seedImageLastUsed(ctx, { name: web.name, atMs: 0 });
  await seedImageLastUsed(ctx, { name: unused.name, atMs: 1000 });

  // holds the pass once it has read the images that imps name, before it drops the one it picked
  const gate = buildQueryGate('image_name');

  const images = ctx.createImagesUnderPressure({
    db: gate.wrap(ctx.db),

    // retention runs after the pass drops the other image, and ends the late imp
    readRetention: () => async () => {
      await removeImp(ctx.db, lateImpID);

      await ctx.artifactDeps.readRetention()();
    },
  });

  gate.arm();

  const eviction = images.runImageEviction();

  await gate.reached;
  await createImp(ctx.db, buildMockNewImp({ id: lateImpID, imageName: 'web' }));

  gate.release();

  await eviction;

  const remaining = await images.listImages();

  expect(remaining.map((image) => image.name)).toStrictEqual([]);
});

test('#runImageEviction rolls back every name and hold if interrupted after dropping the first one', async () => {
  const ctx = await setupTest();

  const images = ctx.createImagesUnderPressure();
  const lines = captureImpdLogs();

  await Bun.write(join(ctx.dataDir, 'images', 'aaaa', 'rootfs.ext4'), 'disk');

  const first = await createImage(
    ctx.db,
    buildMockNewImage({ name: 'first', digest: 'sha256:aaaa' }),
  );

  await createImage(ctx.db, buildMockNewImage({ name: 'second', digest: 'sha256:aaaa' }));
  await seedImageLastUsed(ctx, { name: first.name, atMs: 0 });

  ctx.db.sqlite.run(`
    CREATE TEMP TRIGGER cut_image_eviction BEFORE DELETE ON file_holds
    WHEN OLD.holder = 'images' AND OLD.label = 'second'
    BEGIN SELECT RAISE(ABORT, 'cut image eviction'); END;
  `);

  await images.runImageEviction();

  const remaining = await images.listImages();
  const path = await ctx.storage.openPart(first.storageKey, 'disk');

  const evictionLines = lines.filter((line) => line.includes('image eviction'));

  expect({
    names: remaining.map((image) => image.name),
    bytes: await Bun.file(path).text(),
    evictionLines,
  }).toStrictEqual({
    names: ['first', 'second'],
    bytes: 'disk',
    evictionLines: [expect.stringContaining('cut image eviction')],
  });
});

test('#runImageEviction warns once, not on every pass, while the disk is over the high mark and every image is kept', async () => {
  const ctx = await setupTest();

  const lines = captureImpdLogs();
  const pressure = { usedBytes: 85 * 1024 ** 3, availableBytes: 15 * 1024 ** 3 };

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({
      IMP_DATA_DIR: ctx.dataDir,
      IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
      IMP_IMAGE_EVICT_LOW_PERCENT: '60',
    }),
    db: ctx.db,
    storage: { ...ctx.storage, ...buildStubStoragePressure(pressure) },
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-v1', digest: 'sha256:1' }));

  await images.updateImagePin('web-v1', { isPinned: true, subject: 'cli:owner' }, null);

  await seedImageLastUsed(ctx, { atMs: 0 });

  await images.runImageEviction();
  await images.runImageEviction();

  const kept = await listImages(ctx.db);

  expect({ lines, kept: kept.map((image) => image.name) }).toStrictEqual({
    lines: [
      'WARNING impd.image image eviction: the disk is 85% full, over the high mark of 80%, and no image is left that may be removed; unpin an image, or remove imps or checkpoints, to free space',
    ],
    kept: ['web-v1'],
  });
});

test('#runImageEviction warns again when the disk passes the high mark a second time', async () => {
  const ctx = await setupTest();

  const lines = captureImpdLogs();
  const pressure = { usedBytes: 85 * 1024 ** 3, availableBytes: 15 * 1024 ** 3 };

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({
      IMP_DATA_DIR: ctx.dataDir,
      IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
      IMP_IMAGE_EVICT_LOW_PERCENT: '60',
    }),
    db: ctx.db,
    storage: { ...ctx.storage, ...buildStubStoragePressure(pressure) },
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await images.runImageEviction();

  pressure.usedBytes = 78 * 1024 ** 3;
  pressure.availableBytes = 22 * 1024 ** 3;

  await images.runImageEviction();

  pressure.usedBytes = 85 * 1024 ** 3;
  pressure.availableBytes = 15 * 1024 ** 3;

  await images.runImageEviction();

  expect(lines).toStrictEqual([
    expect.stringContaining('no image is left that may be removed'),
    expect.stringContaining('no image is left that may be removed'),
  ]);
});

test('#runImageEviction does not warn again when the disk dips less than one point below the high mark', async () => {
  const ctx = await setupTest();

  const lines = captureImpdLogs();
  const pressure = { usedBytes: 85 * 1024 ** 3, availableBytes: 15 * 1024 ** 3 };

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({
      IMP_DATA_DIR: ctx.dataDir,
      IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
      IMP_IMAGE_EVICT_LOW_PERCENT: '60',
    }),
    db: ctx.db,
    storage: { ...ctx.storage, ...buildStubStoragePressure(pressure) },
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await images.runImageEviction();

  pressure.usedBytes = 79.5 * 1024 ** 3;
  pressure.availableBytes = 20.5 * 1024 ** 3;

  await images.runImageEviction();

  pressure.usedBytes = 85 * 1024 ** 3;
  pressure.availableBytes = 15 * 1024 ** 3;

  await images.runImageEviction();

  expect(lines).toStrictEqual([expect.stringContaining('no image is left that may be removed')]);
});

test('#runImageEviction warns again when it removes the last image it may and the disk is still over the high mark', async () => {
  const ctx = await setupTest();

  const lines = captureImpdLogs();
  const pressure = { usedBytes: 85 * 1024 ** 3, availableBytes: 15 * 1024 ** 3 };

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({
      IMP_DATA_DIR: ctx.dataDir,
      IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
      IMP_IMAGE_EVICT_LOW_PERCENT: '60',
    }),
    db: ctx.db,
    storage: { ...ctx.storage, ...buildStubStoragePressure(pressure) },
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await images.runImageEviction();

  await createImage(ctx.db, buildMockNewImage({ name: 'web-v1', digest: 'sha256:1' }));
  await seedImageLastUsed(ctx, { atMs: 0 });

  await images.runImageEviction();

  const evictionLines = lines.filter((line) => line.includes('image eviction'));

  expect(evictionLines).toStrictEqual([
    expect.stringContaining('no image is left that may be removed'),
    expect.stringContaining('image eviction: removed web-v1'),
    expect.stringContaining('no image is left that may be removed'),
  ]);
});

test('#runImageEviction warns in the pass that finds its last candidate pinned since it was picked', async () => {
  const ctx = await setupTest();

  const lines = captureImpdLogs();

  // holds the pass once it has read the images that imps name, before it drops the one it picked
  const gate = buildQueryGate('image_name');

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({
      IMP_DATA_DIR: ctx.dataDir,
      IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
      IMP_IMAGE_EVICT_LOW_PERCENT: '60',
    }),
    db: gate.wrap(ctx.db),
    storage: {
      ...ctx.storage,
      ...buildStubStoragePressure({ usedBytes: 85 * 1024 ** 3, availableBytes: 15 * 1024 ** 3 }),
    },
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-v1', digest: 'sha256:1' }));
  await seedImageLastUsed(ctx, { atMs: 0 });

  gate.arm();

  const eviction = images.runImageEviction();

  await gate.reached;

  await ctx.images.updateImagePin('web-v1', { isPinned: true, subject: 'cli:owner' }, null);

  gate.release();

  await eviction;

  expect(lines).toStrictEqual([expect.stringContaining('no image is left that may be removed')]);
});

test('#runImageEviction does not say that no image is left when an image failed to go', async () => {
  const ctx = await setupTest();

  const lines = captureImpdLogs();

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({
      IMP_DATA_DIR: ctx.dataDir,
      IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
      IMP_IMAGE_EVICT_LOW_PERCENT: '60',
    }),
    db: ctx.db,
    storage: {
      ...ctx.storage,
      ...buildStubStoragePressure({ usedBytes: 85 * 1024 ** 3, availableBytes: 15 * 1024 ** 3 }),
    },
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-v1', digest: 'sha256:1' }));
  await seedImageLastUsed(ctx, { atMs: 0 });

  ctx.db.sqlite.run(
    "CREATE TRIGGER fail_name_removal BEFORE DELETE ON image_names BEGIN SELECT RAISE(ABORT, 'the write failed'); END",
  );

  await images.runImageEviction();

  expect(lines).toStrictEqual([
    'WARNING impd.image image eviction: could not remove web-v1: the write failed',
  ]);
});

test('#runImageEviction logs an eviction that fails as an error, and resolves', async () => {
  const ctx = await setupTest();

  const lines = captureImpdLogs();

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({
      IMP_DATA_DIR: ctx.dataDir,
      IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
      IMP_IMAGE_EVICT_LOW_PERCENT: '60',
    }),
    db: ctx.db,
    storage: {
      ...ctx.storage,
      readUsage: () => Promise.reject(new Error('the pool is gone')),
    },
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await images.runImageEviction();

  expect(lines).toStrictEqual(['ERROR impd.image image eviction: the pool is gone']);
});

test('#publishImage replaces a name and its hold together and keeps it across recovery', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();
  const original = await saved.host.createTestImage('web');

  await saved.host.impd.images.updateImageAlias('agent', 'web');

  const id = toTagged<FilesID>('web-new-files');

  await saved.writeImageFiles(id, 'new disk');

  const published = await saved.imageHolds.publishImage(id, {
    name: 'web',
    ref: 'registry.example/web:v2',
    digest: 'sha256:2222',
    arch: readHostGuestArch(),
    check: () => Promise.resolve(null),
  });

  const impd = await saved.host.restartImpd();
  const files = await impd.files.listFiles({ id });
  const previous = await impd.files.listFiles({ id: toTagged<FilesID>(original.id) });
  const named = await impd.images.resolveCallerImage('agent');

  invariant(!isRefused(published) && !isRefused(named));

  const artifact = await readImageArtifact(impd.db, id);
  const path = await impd.storage.openPart(published.storageKey, 'disk');

  expect({
    id: named.id,
    digest: named.digest,
    ref: named.ref,
    artifactRef: artifact?.ref,
    independentStorageKey: named.storageKey !== id,
    bytes: await Bun.file(path).text(),
    holds: files.flatMap((file) => file.holds),
    previousHolds: previous.flatMap((file) => file.holds),
  }).toStrictEqual({
    id,
    digest: 'sha256:2222',
    ref: 'registry.example/web:v2',
    artifactRef: 'registry.example/web:v2',
    independentStorageKey: true,
    bytes: 'new disk',
    holds: [{ feature: 'images', key: '', label: 'web' }],
    previousHolds: [],
  });
});

test('#addImage writes saved files, an OCI sidecar and the guest runtime config', async () => {
  const ctx = await setupTest();

  const digest = `sha256:${'b'.repeat(64)}`;
  const config = { Cmd: ['/bin/sh'], Env: ['HELLO=world'] };

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: digest,
    config: JSON.stringify(config),
  });

  const saved = await ctx.startImageHost({
    boundaries: { images: { createBuilders: () => builder.builders } },
  });

  const impd = saved.host.impd;

  const image = await impd.images.addImage('busybox', 'web');

  invariant(!isRefused(image));

  const files = await impd.files.listFiles({ id: toTagged<FilesID>(image.id) });
  const diskPath = await impd.storage.openPart(image.storageKey, 'disk');
  const storedConfig: unknown = await Bun.file(join(dirname(diskPath), 'config.json')).json();
  const legacyBytes = await countTreeBytes(dirname(diskPath));
  const guestConfig = await runCommand(['debugfs', '-R', 'cat /etc/imp/image.json', diskPath]);
  const byID = await readImageArtifact(impd.db, image.id);

  expect({
    file: files.at(0)?.kind,
    holds: files.at(0)?.holds,
    filesDigest: files.at(0)?.digest,
    isDistinctKey: image.storageKey !== image.id,
    digest: byID?.digest,
    ref: byID?.ref,
    arch: byID?.arch,
    namedBytes: image.sizeBytes,
    byIDBytes: byID?.sizeBytes,
    storedConfig,
    guestConfig: guestConfig.stdout,
  }).toStrictEqual({
    file: 'image',
    holds: [{ feature: 'images', key: '', label: 'web' }],
    filesDigest: null,
    isDistinctKey: true,
    digest,
    ref: 'busybox',
    arch: readHostGuestArch(),
    namedBytes: legacyBytes,
    byIDBytes: legacyBytes,
    storedConfig: config,
    guestConfig: expect.stringContaining('HELLO=world'),
  });
});

test('it refuses to publish an add whose caller lost its token during the export', async () => {
  const ctx = await setupTest();

  const onExport = mock(() => Promise.resolve());

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'unpublished\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
    onExport,
  });

  const saved = await ctx.startImageHost({
    boundaries: { images: { createBuilders: () => builder.builders } },
  });

  const impd = saved.host.impd;

  const original = await saved.host.createTestImage('web');

  const token = buildMockTokenRecord();
  const caller = buildMockPrincipal({ credentialId: token.id });
  const guard: LiveGuard = (queries = impd.db) => readLiveCredential(queries, caller, Date.now());

  await writeTokenRecord(impd.db, token, []);

  await impd.images.updateImageAlias('stable', 'web');

  onExport.mockImplementation(() => removeTokenRecord(impd.db, token.id));

  const added = await impd.images.addImage('busybox', 'web', { guard });

  expect(added).toMatchObject({ code: 'UNAUTHORIZED' });

  const named = await impd.images.readImage('web');
  const aliased = await impd.images.resolveCallerImage('stable');

  invariant(!isRefused(aliased));

  const originalFiles = await impd.files.listFiles({ id: toTagged<FilesID>(original.id) });
  const pending = await impd.files.listFiles({ holder: saved.imageHolds.newHold.holder });

  expect({
    named: named?.id,
    alias: aliased.id,
    holds: originalFiles.flatMap((file) => file.holds),
    pending,
  }).toStrictEqual({
    named: original.id,
    alias: original.id,
    holds: [{ feature: 'images', key: '', label: 'web' }],
    pending: [],
  });
});

test('it refuses to publish a build whose caller may only read since the export began', async () => {
  const ctx = await setupTest();

  const onExport = mock(() => Promise.resolve());

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'unpublished\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
    onExport,
  });

  const saved = await ctx.startImageHost({
    boundaries: { images: { createBuilders: () => builder.builders } },
  });

  const impd = saved.host.impd;

  const original = await saved.host.createTestImage('web');
  const made = await saved.host.client.tokens.create({ name: 'builder', scope: 'manage' });
  const records = await listTokenRecords(impd.db);

  const token = records.find((record) => record.name === 'builder');

  invariant(token);

  await impd.images.updateImageAlias('stable', 'web');

  onExport.mockImplementation(async () => {
    await removeTokenRecord(impd.db, token.id);
    await writeTokenRecord(impd.db, { ...token, scope: 'read', grants: null }, []);
  });

  const building = runUploadedBuild(saved.host, {
    token: made.secret,
    query: 'name=web',
    body: createFilesTar(ctx.dataDir, { Dockerfile: 'FROM scratch\n' }),
  });

  await expect(building).rejects.toMatchObject({ code: 'FORBIDDEN' });

  const named = await impd.images.readImage('web');
  const aliased = await impd.images.resolveCallerImage('stable');

  invariant(!isRefused(aliased));

  const originalFiles = await impd.files.listFiles({ id: toTagged<FilesID>(original.id) });
  const pending = await impd.files.listFiles({ holder: saved.imageHolds.newHold.holder });

  expect({
    named: named?.id,
    alias: aliased.id,
    holds: originalFiles.flatMap((file) => file.holds),
    pending,
  }).toStrictEqual({
    named: original.id,
    alias: original.id,
    holds: [{ feature: 'images', key: '', label: 'web' }],
    pending: [],
  });
});

test.each([
  {
    operation: 'add',
    write: (host: TestImpd) => host.impd.images.addImage('busybox', 'web'),
    contextCopies: 0,
    shortfallBytes: 0,
    publication: { status: 'fulfilled', value: expect.anything() },
    name: 'web',
  },
  {
    operation: 'add',
    write: (host: TestImpd) => host.impd.images.addImage('busybox', 'web'),
    contextCopies: 0,
    shortfallBytes: 512,
    publication: { status: 'fulfilled', value: expect.objectContaining({ code: 'DISK_FULL' }) },
    name: undefined,
  },
  {
    operation: 'build',
    write: (host: TestImpd, body: ReturnType<typeof createFilesTar>) =>
      runUploadedBuild(host, {
        token: TEST_TOKEN,
        query: 'name=web',
        body,
        bodyBytes: body.byteLength,
      }),
    contextCopies: 2,
    shortfallBytes: 0,
    publication: { status: 'fulfilled', value: expect.anything() },
    name: 'web',
  },
  {
    operation: 'build',
    write: (host: TestImpd, body: ReturnType<typeof createFilesTar>) =>
      runUploadedBuild(host, {
        token: TEST_TOKEN,
        query: 'name=web',
        body,
        bodyBytes: body.byteLength,
      }),
    contextCopies: 2,
    shortfallBytes: 512,
    publication: { status: 'rejected', reason: expect.objectContaining({ code: 'DISK_FULL' }) },
    name: undefined,
  },
])(
  'it checks XFS staging for an image $operation with a $shortfallBytes-byte reserve shortfall',
  async (row) => {
    const ctx = await setupTest();

    const dataDir = join(ctx.dataDir, 'admitted');
    const body = createFilesTar(ctx.dataDir, { Dockerfile: 'FROM scratch\n' });
    const freeBytes = 1024 ** 3 + 256 * 1024 ** 2 + row.contextCopies * body.byteLength;
    const tarDirectory = buildImageTarsDir(dataDir);
    const measured = { tarBytes: 0 };

    const builder = buildStubImageBuilder({
      exported: [createFilesTar(ctx.dataDir, { hello: 'admitted\n' })],
      repoDigest: `sha256:${'c'.repeat(64)}`,
    });

    mkdirSync(dataDir);

    const saved = await ctx.startImageHost({
      dataDir,
      env: { IMP_STORAGE_BACKEND: 'xfs', IMP_DISK_RESERVE_GIB: '1' },
      boundaries: {
        images: { createBuilders: () => builder.builders },
        readDiskSpace: () => {
          const tarBytes = listFilesUnder(tarDirectory).reduce(
            (bytes, path) => bytes + statSync(path).blocks * 512,
            0,
          );

          const usedBytes = tarBytes === 0 ? 0 : tarBytes + row.shortfallBytes;

          measured.tarBytes = Math.max(measured.tarBytes, tarBytes);

          return Promise.resolve({ usedBytes, availableBytes: freeBytes - usedBytes });
        },
      },
    });

    const publication = await toSettledResult<unknown>(row.write(saved.host, body));
    const named = await saved.host.impd.images.readImage('web');

    expect({ publication, name: named?.name, measured: measured.tarBytes > 0 }).toStrictEqual({
      publication: row.publication,
      name: row.name,
      measured: true,
    });
  },
);

test('it publishes a build through saved files and keeps the build digest as the source digest', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'built\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const saved = await ctx.startImageHost({
    boundaries: { images: { createBuilders: () => builder.builders } },
  });

  const impd = saved.host.impd;
  const contextPath = join(ctx.dataDir, 'build.tar');

  await Bun.write(contextPath, createFilesTar(ctx.dataDir, { Dockerfile: 'FROM scratch\n' }));

  await runUploadedBuild(saved.host, {
    token: TEST_TOKEN,
    query: 'name=built',
    body: Bun.file(contextPath),
  });

  const image = await impd.images.readImage('built');

  invariant(image);

  const id = toTagged<FilesID>(image.id);

  const files = await impd.files.listFiles({ id });
  const byID = await readImageArtifact(impd.db, id);

  expect({
    saved: files.map((file) => ({ id: file.id, digest: file.digest, holds: file.holds })),
    sourceDigest: byID?.digest,
    ref: byID?.ref,
    arch: byID?.arch,
  }).toStrictEqual({
    saved: [{ id, digest: null, holds: [{ feature: 'images', key: '', label: 'built' }] }],
    sourceDigest: expect.stringMatching(/^imp-build-[a-f\d]{64}$/u),
    ref: 'imp/built:latest',
    arch: readHostGuestArch(),
  });
});

test('#ensureBuilderImage publishes the daemon’s reserved image with its own hold', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();

  const config = loadConfig({ IMP_DATA_DIR: saved.host.dataDir });
  const digest = `sha256:${'d'.repeat(64)}`;

  const ociFetch = createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest,
        architecture: { x86_64: 'amd64', arm64: 'arm64' }[config.guestArch],
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
      },
    ],
  });

  updateEnv('PATH', ociFetch.path);

  await saved.host.impd.images.ensureBuilderImage();

  const named = await saved.host.impd.images.readImage(BUILDER_IMAGE);

  invariant(named);

  const files = await saved.host.impd.files.listFiles({ id: toTagged<FilesID>(named.id) });

  expect({
    digest: named.digest,
    ref: named.ref,
    arch: named.arch,
    holds: files.at(0)?.holds,
  }).toStrictEqual({
    digest,
    ref: config.build.image,
    arch: config.guestArch,
    holds: [{ feature: 'images', key: '', label: BUILDER_IMAGE }],
  });
});

test('#runImageEviction keeps a named image in use and sweeps an unused disk on the running daemon', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();

  const impd = saved.host.impd;

  const used = await saved.host.createTestImage('used');
  const unused = await saved.host.createTestImage('unused');

  await createImp(saved.host.db, buildMockNewImp({ imageName: used.name, imageArtifactId: null }));
  await seedImageLastUsed(saved.host, { atMs: 0 });

  saved.host.diskUsage.usedBytes = 85 * 1024 ** 3;
  saved.host.diskUsage.availableBytes = 15 * 1024 ** 3;

  await impd.images.runImageEviction();

  const use = await impd.images.readImage(used.name);
  const freed = await impd.files.listFiles({ id: toTagged<FilesID>(unused.id) });

  expect({ name: use?.id, idle: freed }).toStrictEqual({ name: used.id, idle: [] });
});

test('#runImageEviction reclaims an unused image while a staged checkpoint keeps its disk', async () => {
  const ctx = await setupTest();

  const staged = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();

  const saved = await ctx.startImageHost({
    createStorage: (dataDir) => {
      const storage = createXfsBackend({
        dataDir,
        run: runCommand,
        now: Date.now,
        cloneFile: copyFile,
      });

      return {
        ...storage,
        captureArtifactDisk: async (key, impId, signal) => {
          const bytes = await storage.captureArtifactDisk(key, impId, signal);

          staged.resolve();

          await release.promise;

          return bytes;
        },
      };
    },
  });

  saved.stack.defer(release.resolve);

  const impd = saved.host.impd;

  const used = await saved.host.createTestImage('used');
  const unused = await saved.host.createTestImage('unused');

  await impd.imps.createImp({ name: 'dev', image: used.name });

  await seedImageLastUsed(saved.host, { atMs: 0 });

  const capture = saved.host.client.checkpoints.create({ name: 'dev', label: 'before-eviction' });

  await Promise.race([staged.promise, capture]);

  saved.host.diskUsage.usedBytes = 85 * 1024 ** 3;
  saved.host.diskUsage.availableBytes = 15 * 1024 ** 3;

  await impd.images.runImageEviction();

  release.resolve();

  const checkpoint = await capture;
  const captured = await impd.files.listFiles({ id: toTagged<FilesID>(checkpoint.id) });
  const evicted = await impd.files.listFiles({ id: toTagged<FilesID>(unused.id) });

  expect({ captured: captured.map((file) => file.kind), evicted }).toStrictEqual({
    captured: ['checkpoint'],
    evicted: [],
  });
});

test('#afterImps opens requests when an unrelated file cannot be reclaimed and retention retries it', async () => {
  const ctx = await setupTest();

  const cut = { key: '' };

  const saved = await ctx.startImageHost({
    createStorage: (dataDir) => {
      const storage = createXfsBackend({ dataDir, run: runCommand, now: Date.now });

      return {
        ...storage,
        removeArtifact: (key) =>
          key === cut.key
            ? Promise.reject(new Error('test removal failed'))
            : storage.removeArtifact(key),
      };
    },
  });

  const unrelated = await saved.host.createTestImage('unused');

  const id = toTagged<FilesID>('unpublished');

  await saved.host.impd.images.removeImage('unused');
  await saved.writeImageFiles(id, 'unpublished disk');

  cut.key = unrelated.storageKey;

  const impd = await saved.host.restartImpd();
  const pending = await impd.files.listFiles({ holder: impd.imagePublishing.newHold.holder });

  const ready = impd.isStarted();

  cut.key = '';

  const swept = await impd.files.sweep({ isDryRun: false, removesUnknown: false });

  expect({ ready, pending, removed: swept.removed }).toStrictEqual({
    ready: true,
    pending: [],
    removed: [unrelated.id],
  });
});

test('it refuses a create whose resolved image lost its name while a reader still holds its files', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();

  const impd = saved.host.impd;

  await saved.host.createTestImage('web');

  const image = await impd.images.resolveCallerImage('web');

  invariant(!isRefused(image));

  const id = toTagged<FilesID>(image.id);

  const reader = await impd.files.openFiles([id]);

  saved.stack.defer(reader.close);

  await impd.images.removeImage('web');

  await expect(impd.imps.createImp({ name: 'stale', image, start: false })).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });

  const imps = await impd.db.selectFrom('imps').select('id').where('name', '=', 'stale').execute();
  const files = await impd.files.listFiles({ id });

  const openPath = reader.paths.get(id)?.disk;

  invariant(openPath !== undefined);

  expect({
    imps,
    files: files.map((file) => ({ id: file.id, holds: file.holds })),
    bytes: await Bun.file(openPath).text(),
  }).toStrictEqual({
    imps: [],
    files: [{ id, holds: [] }],
    bytes: 'rootfs',
  });
});

test('#publishImage preserves the digest of a sealed artifact when it adds the image metadata', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();

  const id = toTagged<FilesID>('sealed-web');

  const signal = new AbortController().signal;

  await saved.writeImageFiles(id, 'sealed disk');

  const [sealed] = await saved.host.impd.files.sealFiles([id], signal);

  invariant(sealed?.digest !== null && sealed?.digest !== undefined);

  const published = await saved.imageHolds.publishImage(id, {
    name: 'web',
    ref: 'registry.example/web:v2',
    digest: 'sha256:2222',
    arch: readHostGuestArch(),
    check: () => Promise.resolve(null),
  });

  const artifact = await readArtifact(saved.host.db, id);

  invariant(!isRefused(published) && artifact !== undefined);

  const disk = await saved.host.impd.storage.openPart(artifact.storageKey, 'disk');
  const [hash] = await runPartHashes([disk], signal, runCommand);

  invariant(hash !== undefined);

  const manifest = buildArtifactManifest({
    kind: artifact.kind,
    parentDigest: null,
    meta: artifact.meta,
    parts: [{ part: 'disk', ...hash }],
  });

  expect({
    seal: artifact.digest,
    rebuilt: manifest.digest,
    ref: published.ref,
    digest: published.digest,
  }).toStrictEqual({
    seal: sealed.digest,
    rebuilt: sealed.digest,
    ref: 'registry.example/web:v2',
    digest: 'sha256:2222',
  });
});

test('#publishImage keeps the original ref and arch by artifact ID after the name goes', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();

  const id = toTagged<FilesID>('retained-web');
  const arch = readHostGuestArch();

  await saved.writeImageFiles(id, 'retained disk');
  await saved.host.impd.files.sealFiles([id], new AbortController().signal);

  await saved.imageHolds.publishImage(id, {
    name: 'web',
    ref: 'registry.example/web:v2',
    digest: 'sha256:2222',
    arch,
    check: () => Promise.resolve(null),
  });

  const pin = { holder: saved.host.impd.openHolds('metadata-test').buildHolder('image-reader') };

  await saved.host.impd.tableCore.transact((trx) => saved.host.impd.files.holdFiles(trx, id, pin));
  await saved.host.impd.images.removeImage('web');

  const copyPath = join(ctx.dataDir, 'images.sqlite');

  await writeConsistentCopy(saved.host.db, copyPath);

  const reopened = await openDatabaseFile(copyPath, Date.now);

  saved.stack.defer(() => reopened.destroy());

  const hostArch = Object.getOwnPropertyDescriptor(process, 'arch');

  invariant(hostArch !== undefined);

  Object.defineProperty(process, 'arch', {
    ...hostArch,
    value: arch === 'arm64' ? 'x64' : 'arm64',
  });

  try {
    const image = await readImageArtifact(reopened, id);

    expect({ ref: image?.ref, arch: image?.arch }).toStrictEqual({
      ref: 'registry.example/web:v2',
      arch,
    });
  } finally {
    Object.defineProperty(process, 'arch', hostArch);
  }
});

test('#publishImage refuses conflicting metadata for an ID that already owns a name', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();

  const id = toTagged<FilesID>('reused-web');

  await saved.writeImageFiles(id, 'disk');

  const original = await saved.imageHolds.publishImage(id, {
    name: 'web',
    ref: 'registry.example/web:v1',
    digest: 'sha256:1111',
    arch: readHostGuestArch(),
    check: () => Promise.resolve(null),
  });

  invariant(!isRefused(original));

  await saved.writeImageFiles(id, 'unused disk');

  await expect(
    saved.imageHolds.publishImage(id, {
      name: 'web',
      ref: 'registry.example/web:v2',
      digest: 'sha256:2222',
      arch: readHostGuestArch(),
      check: () => Promise.resolve(null),
    }),
  ).resolves.toMatchObject({ code: 'CONFLICT' });

  const named = await saved.host.impd.images.readImage('web');
  const files = await saved.host.impd.files.listFiles({ id });

  expect({ named, holds: files.flatMap((file) => file.holds) }).toStrictEqual({
    named: original,
    holds: [{ feature: 'images', key: '', label: 'web' }],
  });
});

test('#publishImage releases the unpublished hold when its check aborts', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();

  const id = toTagged<FilesID>('cancelled-web');

  await saved.writeImageFiles(id, 'cancelled disk');

  await expect(
    saved.imageHolds.publishImage(id, {
      name: 'web',
      ref: 'registry.example/web:v2',
      digest: 'sha256:2222',
      arch: readHostGuestArch(),
      check: () => {
        const reason: unknown = AbortSignal.abort().reason;

        invariant(reason instanceof DOMException);

        return Promise.reject(reason);
      },
    }),
  ).rejects.toMatchObject({ name: 'AbortError' });

  const swept = await saved.host.impd.files.sweep({ isDryRun: false, removesUnknown: false });

  expect(swept.removed).toStrictEqual([id]);
});

test('#publishImage releases the unpublished hold if an alias takes the name', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();

  await saved.host.createTestImage('web');
  await saved.host.impd.images.updateImageAlias('agent', 'web');

  const id = toTagged<FilesID>('agent-unpublished');

  await saved.writeImageFiles(id, 'refused disk');

  await expect(
    saved.imageHolds.publishImage(id, {
      name: 'agent',
      ref: 'registry.example/agent:v2',
      digest: 'sha256:2222',
      arch: readHostGuestArch(),
      check: () => Promise.resolve(null),
    }),
  ).resolves.toMatchObject({ code: 'CONFLICT' });

  const swept = await saved.host.impd.files.sweep({ isDryRun: false, removesUnknown: false });

  expect(swept.removed).toContain(id);
});

test('#publishImage rolls the name back if the image metadata owner refuses the write', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();
  const existing = await saved.host.createTestImage('web');

  const id = toTagged<FilesID>('metadata-refused');

  await saved.writeImageFiles(id, 'new disk');

  const holds = createImageHolds(
    buildImageHoldDeps(saved.host.db, {
      openHolds: () => ({ buildHolder: () => saved.imageHolds.newHold.holder }),
      dropFiles: () => Promise.resolve(),
      writeMetadata: () => Promise.reject(new Error('image metadata write refused')),
    }),
    { config: { guestArch: readHostGuestArch() }, log: buildImpdLog('image') },
  );

  await expect(
    holds.publishImage(id, {
      name: 'web',
      ref: 'registry.example/web:v2',
      digest: 'sha256:2222',
      arch: readHostGuestArch(),
    }),
  ).rejects.toThrow('image metadata write refused');

  const named = await saved.host.impd.images.readImage('web');
  const byID = await readImageArtifact(saved.host.db, id);

  expect({ named: named?.id, byID }).toStrictEqual({ named: existing.id, byID: undefined });
});

test('#publishImage retries a failed hold release without sweeping a live publication', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();

  const failed = toTagged<FilesID>('failed-web');
  const live = toTagged<FilesID>('live-web');

  await saved.writeImageFiles(failed, 'failed disk');
  await saved.writeImageFiles(live, 'live disk');

  saved.host.db.sqlite.run(`
    CREATE TEMP TRIGGER fail_image_release BEFORE DELETE ON file_holds
    WHEN OLD.holder = 'images:new' AND OLD.artifact_id = 'failed-web'
    BEGIN SELECT RAISE(ABORT, 'hold release failed'); END;
  `);

  await expect(
    saved.imageHolds.publishImage(failed, {
      name: 'web',
      ref: 'registry.example/web:v2',
      digest: 'sha256:2222',
      arch: readHostGuestArch(),
      check: () => Promise.reject(new Error('publication refused')),
    }),
  ).rejects.toThrow('publication refused');

  await saved.host.tickers.fire('image-publication-cleanup');

  const pending = await saved.host.impd.files.listFiles({ id: failed });

  saved.host.db.sqlite.run('DROP TRIGGER fail_image_release');

  await saved.host.tickers.fire('image-publication-cleanup');

  const remaining = await saved.host.impd.files.listFiles({
    holder: saved.imageHolds.newHold.holder,
  });

  const released = await saved.host.impd.files.listFiles({ id: failed });

  expect({
    pending: pending.map((file) => file.id),
    remaining: remaining.map((file) => file.id),
    released,
  }).toStrictEqual({ pending: [failed], remaining: [live], released: [] });
});

test('#afterImps releases files whose publication was interrupted while transferring the name', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();
  const existing = await saved.host.createTestImage('web');

  const id = toTagged<FilesID>('web-interrupted');

  await saved.writeImageFiles(id, 'interrupted disk');

  const lines = captureImpdLogs();

  saved.host.db.sqlite.run(`
    CREATE TEMP TRIGGER cut_image_publication BEFORE DELETE ON file_holds
    WHEN OLD.holder = 'images:new'
    BEGIN
      SELECT CASE WHEN EXISTS (
        SELECT 1 FROM file_holds
        WHERE holder = 'images' AND label = 'web' AND artifact_id = OLD.artifact_id
      ) THEN RAISE(ABORT, 'cut image publication')
      ELSE RAISE(ABORT, 'cleanup also failed') END;
    END;
  `);

  await expect(
    saved.imageHolds.publishImage(id, {
      name: 'web',
      ref: 'registry.example/web:v2',
      digest: 'sha256:2222',
      arch: readHostGuestArch(),
      check: () => Promise.resolve(null),
    }),
  ).rejects.toThrow('cut image publication');

  saved.host.db.sqlite.run('DROP TRIGGER cut_image_publication');

  const pending = await saved.host.impd.files.listFiles({ id });
  const artifacts = await readArtifacts(saved.host.db);

  const artifact = artifacts.find((stored) => stored.id === id);

  invariant(artifact);

  const oldPath = await saved.host.impd.storage.openPart(artifact.storageKey, 'disk');

  const pendingMetadata = await saved.host.db
    .selectFrom('image_file_metadata')
    .select('files_id')
    .where('files_id', '=', id)
    .executeTakeFirst();

  const impd = await saved.host.restartImpd();
  const afterRestart = await impd.files.listFiles({ id });
  const named = await impd.images.readImage('web');

  const cleanupWarnings = lines.filter((line) => line.includes('unpublished image files'));

  expect({
    nameID: named?.id,
    cutHolds: pending.flatMap((file) => file.holds),
    pendingMetadata,
    afterRestart,
    bytesRemain: await Bun.file(oldPath).exists(),
    cleanupWarnings,
  }).toStrictEqual({
    nameID: existing.id,
    cutHolds: [{ feature: 'images', key: 'new' }],
    pendingMetadata: undefined,
    afterRestart: [],
    bytesRemain: false,
    cleanupWarnings: [expect.stringContaining('web-interrupted: cleanup also failed')],
  });
});

test('#removeImage lets Files reclaim the metadata with the image disk', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();

  const id = toTagged<FilesID>('unneeded-web');

  await saved.writeImageFiles(id, 'unneeded disk');

  await saved.imageHolds.publishImage(id, {
    name: 'web',
    ref: 'registry.example/web:v2',
    digest: 'sha256:2222',
    arch: readHostGuestArch(),
    check: () => Promise.resolve(null),
  });

  await saved.host.impd.images.removeImage('web');

  const swept = await saved.host.impd.files.sweep({ isDryRun: false, removesUnknown: false });

  const metadata = await saved.host.db
    .selectFrom('image_file_metadata')
    .select('files_id')
    .where('files_id', '=', id)
    .executeTakeFirst();

  expect({ removed: swept.removed, metadata }).toStrictEqual({
    removed: [id],
    metadata: undefined,
  });
});

test('#removeImage keeps an open reader after dropping the last name and hold', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();
  const image = await saved.host.createTestImage('web');

  const id = toTagged<FilesID>(image.id);
  const files = saved.host.impd.files;

  const reader = await files.openFiles([id]);

  saved.stack.defer(reader.close);

  const readPath = reader.paths.get(id)?.disk;

  invariant(readPath !== undefined);

  await saved.host.impd.images.removeImage('web');
  await files.sweep({ isDryRun: false, removesUnknown: false });

  const sourcePath = await saved.host.impd.storage.openPart(image.storageKey, 'disk');
  const sourceExists = await Bun.file(sourcePath).exists();
  const bytes = await Bun.file(readPath).text();

  await reader.close();

  const swept = await files.sweep({ isDryRun: false, removesUnknown: false });

  expect({ sourceExists, bytes, removed: swept.removed }).toStrictEqual({
    sourceExists: true,
    bytes: 'rootfs',
    removed: [id],
  });
});

test('#resolveImage answers NOT_FOUND for a name no image has', async () => {
  const ctx = await setupTest();

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  const resolving = images.resolveImage('missing');

  await expect(resolving).resolves.toMatchObject({
    code: 'NOT_FOUND',
    message: 'image missing not found',
  });
});

test('#resolveImage answers NOT_FOUND naming the default image when neither default image exists', async () => {
  const ctx = await setupTest();

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir, IMP_DEFAULT_IMAGE: 'tools' }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  const resolving = images.resolveImage();

  await expect(resolving).resolves.toMatchObject({
    code: 'NOT_FOUND',
    message: 'image tools not found',
  });
});

test('#removeImage answers NOT_FOUND for a name no image has', async () => {
  const ctx = await setupTest();

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  const removing = images.removeImage('missing');

  await expect(removing).resolves.toMatchObject({
    code: 'NOT_FOUND',
    message: 'image missing not found',
  });
});

test('#removeImage keeps the pin and files while another name uses the artifact', async () => {
  const ctx = await setupTest();

  await Bun.write(join(ctx.dataDir, 'images', 'dddd', 'rootfs.ext4'), 'rootfs');

  const web = await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:dddd' }));

  await createImage(ctx.db, buildMockNewImage({ name: 'web-copy', digest: 'sha256:dddd' }));

  await ctx.db
    .transaction()
    .execute((trx) => writeArtifactHold(trx, web.id, { holder: 'pin:owner', label: 'reserved' }));

  await ctx.images.removeImage('web');

  await runArtifactRetention(ctx);

  const rootfs = await ctx.storage.openPart(web.storageKey, 'disk');
  const remaining = await ctx.images.readImage('web-copy');

  expect({ pinned: remaining?.isPinned, diskExists: existsSync(rootfs) }).toStrictEqual({
    pinned: true,
    diskExists: true,
  });
});

test('#removeImage drops the name only, and retention removes the files once nothing holds the artifact', async () => {
  const ctx = await setupTest();

  await Bun.write(join(ctx.dataDir, 'images', 'dddd', 'rootfs.ext4'), 'rootfs');

  const web = await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:dddd' }));
  const rootfs = await ctx.storage.openPart(web.storageKey, 'disk');

  await ctx.images.removeImage('web');

  const named = await readImageByName(ctx.db, 'web');

  const keptUntilRetention = existsSync(rootfs);

  await runArtifactRetention(ctx);

  expect(named).toBeUndefined();
  expect(keptUntilRetention).toBeTrue();
  expect(existsSync(rootfs)).toBeFalse();
});

test('#publishImage keeps the files that it replaced on ZFS until the last imp whose disk is a clone of them goes', async () => {
  const ctx = await setupTest();

  const saved = await ctx.startImageHost({
    createStorage: buildStubZfsStorage('tank/imp').createStorage,
  });

  const impd = saved.host.impd;
  const old = toTagged<FilesID>('web-old');
  const replacement = toTagged<FilesID>('web-new');

  await saved.publishWeb(old);

  await createReadyImp(saved.host.client, { name: 'cedar', image: 'web' });

  await saved.publishWeb(replacement);

  await runArtifactRetention(saved.host);

  const withImp = await impd.files.listFiles({ kind: 'image' });

  await saved.host.client.imps.remove({ name: 'cedar' });

  await runArtifactRetention(saved.host);

  const withoutImp = await impd.files.listFiles({ kind: 'image' });

  expect({
    withImp: withImp.map((files) => files.id),
    withoutImp: withoutImp.map((files) => files.id),
  }).toStrictEqual({ withImp: [old, replacement], withoutImp: [replacement] });
});

test('#publishImage lets the files that it replaced go on XFS, where the disk of an imp is a copy of them', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();

  const impd = saved.host.impd;
  const replacement = toTagged<FilesID>('web-new');

  await saved.publishWeb(toTagged<FilesID>('web-old'));

  const imp = await createReadyImp(saved.host.client, { name: 'cedar', image: 'web' });

  await saved.publishWeb(replacement);

  await runArtifactRetention(saved.host);

  const files = await impd.files.listFiles({ kind: 'image' });

  const disk = impd.storage.resolveImpPaths(imp.id).disk;

  expect({ files: files.map((each) => each.id), disk: await Bun.file(disk).text() }).toStrictEqual({
    files: [replacement],
    disk: 'disk of web-old',
  });
});

test.each([
  { kind: 'an unlabelled', hold: { holder: 'pin:owner' } },
  { kind: 'a labelled', hold: { holder: 'pin:owner', label: 'reserved' } },
])('#removeImage drops $kind pin with the last name', async (row) => {
  const ctx = await setupTest();

  await Bun.write(join(ctx.dataDir, 'images', 'dddd', 'rootfs.ext4'), 'rootfs');

  const web = await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:dddd' }));
  const rootfs = await ctx.storage.openPart(web.storageKey, 'disk');

  await ctx.db.transaction().execute((trx) => writeArtifactHold(trx, web.id, row.hold));
  await ctx.images.removeImage('web');

  const named = await ctx.images.readImage('web');

  await runArtifactRetention(ctx);

  const holds = await ctx.db
    .selectFrom('file_holds')
    .select(['holder', 'label'])
    .where('artifact_id', '=', web.id)
    .execute();

  const artifact = await ctx.db
    .selectFrom('artifacts')
    .select('state')
    .where('id', '=', web.id)
    .executeTakeFirst();

  expect({ named, holds, artifact, diskExists: existsSync(rootfs) }).toStrictEqual({
    named: undefined,
    holds: [],
    artifact: undefined,
    diskExists: false,
  });
});

test.each<[string, (images: Awaited<ReturnType<typeof setupTest>>['images']) => Promise<unknown>]>([
  ['addImage', (images) => images.addImage('--help', 'x')],
  ['checkNewName', (images) => images.checkNewName(BUILDER_IMAGE, 'oci')],
  ['removeImage', (images) => images.removeImage('gone')],
  ['resolveImage', (images) => images.resolveImage('gone')],
  ['resolveCallerImage', (images) => images.resolveCallerImage('gone')],
  ['updateImageAlias', (images) => images.updateImageAlias('agent', 'gone')],
  ['removeImageAlias', (images) => images.removeImageAlias('gone')],
  [
    'updateImagePin',
    (images) => images.updateImagePin('gone', { isPinned: true, subject: 'tester' }, null),
  ],
])('it returns the refusal of %s', async (_name, call) => {
  const ctx = await setupTest();

  await expect(call(ctx.images)).resolves.toMatchObject({ kind: 'refused' });
});

test('#addImage returns the refusal of an image over the file limit', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { one: '1\n', two: '2\n', three: '3\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const saved = await ctx.startImageHost({
    env: { IMP_BUILD_IMAGE_MAX_FILES: '1' },
    boundaries: { images: { createBuilders: () => builder.builders } },
  });

  await expect(saved.host.impd.images.addImage('busybox', 'web')).resolves.toStrictEqual(
    buildLimitRefusal('files', 1),
  );
});

test('#resolveImage returns an alias’s target and bumps its last use in the same statement', async () => {
  const ctx = await setupTest();
  const created = await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }), 1000);

  await ctx.images.updateImageAlias('agent', 'base-1');

  const image = await ctx.images.resolveImage('agent');
  const uses = await ctx.readLastUses();

  expect(image).toStrictEqual(created);
  expect(uses.map((use) => use.lastUsedAt)).toStrictEqual([5000]);
});

test('#resolveImage prefers an image of the name over an alias', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');

  await expect(ctx.images.resolveImage('base-1')).resolves.toMatchObject({ name: 'base-1' });
});

test('#resolveImage answers NOT_FOUND for a name that is neither an image nor an alias', async () => {
  const ctx = await setupTest();

  await expect(ctx.images.resolveImage('agent')).resolves.toMatchObject({
    code: 'NOT_FOUND',
    message: 'image agent not found',
  });
});

test('#resolveImage answers NOT_FOUND for an alias that was removed', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');
  await ctx.images.removeImageAlias('agent');

  await expect(ctx.images.resolveImage('agent')).resolves.toMatchObject({ code: 'NOT_FOUND' });
});

test('#updateImageAlias moving an alias changes later creates and leaves existing imps', async () => {
  const ctx = await setupTest();
  const older = await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));
  const newer = await createImage(ctx.db, buildMockNewImage({ name: 'base-2' }));

  await ctx.images.updateImageAlias('agent', 'base-1');

  const before = await ctx.images.resolveImage('agent');

  await ctx.images.updateImageAlias('agent', 'base-2');

  const after = await ctx.images.resolveImage('agent');

  expect([before, after]).toMatchObject([{ id: older.id }, { id: newer.id }]);
});

test('#resolveImage resolves the default image name as an alias', async () => {
  const ctx = await setupTest();

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir, IMP_DEFAULT_IMAGE: 'agent' }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  const created = await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await images.updateImageAlias('agent', 'base-1');

  await expect(images.resolveImage()).resolves.toStrictEqual(created);
});

test('#resolveImage falls back to the built-in default image when the configured name is neither an image nor an alias', async () => {
  const ctx = await setupTest();

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir, IMP_DEFAULT_IMAGE: 'agent' }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  const created = await createImage(ctx.db, buildMockNewImage({ name: 'ubuntu' }));

  await expect(images.resolveImage()).resolves.toStrictEqual(created);
});

test('#findDefaultImage finds the image the default image name is an alias for', async () => {
  const ctx = await setupTest();

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir, IMP_DEFAULT_IMAGE: 'agent' }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  const created = await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await images.updateImageAlias('agent', 'base-1');

  await expect(images.findDefaultImage()).resolves.toStrictEqual(created);
});

test('#updateImageAlias returns the image it already points at', async () => {
  const ctx = await setupTest();
  const created = await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');

  await expect(ctx.images.updateImageAlias('agent', 'base-1')).resolves.toStrictEqual(created);
});

test('#updateImageAlias leaves the last use of the target alone', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }), 1000);

  await ctx.images.updateImageAlias('agent', 'base-1');

  const uses = await ctx.readLastUses();

  expect(uses.map((use) => use.lastUsedAt)).toStrictEqual([1000]);
});

test('#updateImageAlias lets one image hold several aliases', async () => {
  const ctx = await setupTest();
  const created = await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('stable', 'base-1');
  await ctx.images.updateImageAlias('agent', 'base-1');

  const aliases = await ctx.images.listImageAliases([created.name]);

  expect(aliases.get(created.name)).toStrictEqual(['agent', 'stable']);
});

test('#updateImageAlias alias refuses an image’s name', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));
  await createImage(ctx.db, buildMockNewImage({ name: 'base-2' }));

  await expect(ctx.images.updateImageAlias('base-2', 'base-1')).resolves.toMatchObject({
    code: 'CONFLICT',
  });
});

test('#updateImageAlias answers NOT_FOUND for an image that does not exist', async () => {
  const ctx = await setupTest();

  await expect(ctx.images.updateImageAlias('agent', 'missing')).resolves.toMatchObject({
    code: 'NOT_FOUND',
    message: 'image missing not found',
  });
});

test('#updateImageAlias answers NOT_FOUND for an image that is an alias', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');

  await expect(ctx.images.updateImageAlias('stable', 'agent')).resolves.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('#removeImageAlias answers NOT_FOUND for an alias that does not exist', async () => {
  const ctx = await setupTest();

  await expect(ctx.images.removeImageAlias('agent')).resolves.toMatchObject({
    code: 'NOT_FOUND',
    message: 'image alias agent not found',
  });
});

test('#removeImageAlias refuses a caller whose token row is gone, and keeps the alias', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const removing = ctx.images.removeImageAlias('agent', (queries = ctx.db) =>
    readLiveCredential(queries, caller, Date.now()),
  );

  await expect(removing).resolves.toMatchObject({ code: 'UNAUTHORIZED' });

  const found = await ctx.images.resolveCallerImage('agent');

  expect(found).toMatchObject({ name: 'base-1' });
});

test('#removeImageAlias reads the caller first in the transaction that removes the alias', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await ctx.images.removeImageAlias('agent', (queries = ctx.db) =>
    readLiveCredential(queries, caller, Date.now()),
  );

  expect(log.readWriteTransaction('image_aliases').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#removeImage refuses a caller whose token row is gone, and keeps the image', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const removing = ctx.images.removeImage('web', (queries = ctx.db) =>
    readLiveCredential(queries, caller, Date.now()),
  );

  await expect(removing).resolves.toMatchObject({ code: 'UNAUTHORIZED' });

  const found = await readImageByName(ctx.db, 'web');

  expect(found?.name).toBe('web');
});

test('#removeImage reads the caller first in the transaction that removes the image name', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  const token = buildMockTokenRecord();

  await writeTokenRecord(ctx.db, token, []);

  const caller = buildMockPrincipal({ credentialId: token.id, revokedBy: [token.id] });
  const log = buildStatementLog(ctx.db);

  await ctx.images.removeImage('web', (queries = ctx.db) =>
    readLiveCredential(queries, caller, Date.now()),
  );

  expect(log.readWriteTransaction('image_names').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#addImage refuses a name an alias holds, before any pull', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');

  await expect(ctx.images.addImage('busybox', 'agent')).resolves.toMatchObject({
    code: 'CONFLICT',
  });
});

test('#removeImage refuses an image an alias points at, and names the alias', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('stable', 'base-1');
  await ctx.images.updateImageAlias('agent', 'base-1');

  const removing = ctx.images.removeImage('base-1');

  await expect(removing).resolves.toMatchObject({
    code: 'CONFLICT',
    message: expect.stringContaining('agent, stable'),
  });
});

test('#removeImage removes the image once its alias is gone', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');
  await ctx.images.removeImageAlias('agent');
  await ctx.images.removeImage('base-1');

  const image = await readImageByName(ctx.db, 'base-1');

  expect(image).toBeUndefined();
});

test('#resolveImage reads an alias and records its use in one transaction', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');

  const statements: string[] = [];

  hookSQLiteStatements(ctx.db.sqlite, (statement) => {
    statements.push(statement);
  });

  await ctx.images.resolveImage('agent');

  const transaction = statements.slice(statements.lastIndexOf('begin'));

  expect(transaction).toStrictEqual([
    'begin',
    expect.stringMatching(/^select "name" from "image_aliases"/u),
    expect.stringMatching(/^select "artifacts"\."id"/u),
    expect.stringMatching(/^update "image_file_metadata" set "last_used_at"/u),
    'commit',
  ]);
});

test('#resolveImage answers NOT_FOUND for an alias removed between the image lookup and the alias lookup', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');

  hookSQLiteStatements(ctx.db.sqlite, (statement) => {
    if (statement.startsWith('select "name" from "image_aliases"')) {
      seedRemovedImageAliases(ctx);
    }
  });

  await expect(ctx.images.resolveImage('agent')).resolves.toMatchObject({
    code: 'NOT_FOUND',
    message: 'image agent not found',
  });
});

test('#addImage refuses a name derived from its ref when an alias holds it, before any pull', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('busybox', 'base-1');

  await expect(ctx.images.addImage('busybox:1.37')).resolves.toMatchObject({ code: 'CONFLICT' });
});

test('#updateImageAlias refuses the name imp-builder, which is impd’s', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await expect(ctx.images.updateImageAlias(BUILDER_IMAGE, 'base-1')).resolves.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test('#runImageBuild refuses a name an alias holds before it reads the build context', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');

  await expect(ctx.images.runImageBuild('/no-such-context', 'agent')).rejects.toMatchObject({
    code: 'CONFLICT',
  });
});

test('#removeImage answers CONFLICT naming both the imps and the aliases of an image', async () => {
  const ctx = await setupTest();
  const created = await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await createImp(
    ctx.db,
    buildMockNewImp({ name: 'dev', imageName: created.name, imageArtifactId: created.id }),
  );

  await ctx.images.updateImageAlias('agent', 'base-1');

  await expect(ctx.images.removeImage('base-1')).resolves.toMatchObject({
    code: 'CONFLICT',
    message:
      'image base-1 is used by 1 imp(s) and pointed at by alias agent; remove it with image unalias first',
  });
});

test('#removeImage answers CONFLICT when an alias is set after the first check', async () => {
  const ctx = await setupTest();
  const created = await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  const state = { isAliasAdded: false };

  hookSQLiteStatements(ctx.db.sqlite, (statement) => {
    if (statement === 'begin' && !state.isAliasAdded) {
      state.isAliasAdded = true;

      seedImageAlias(ctx, 'agent', created);
    }
  });

  await expect(ctx.images.removeImage('base-1')).resolves.toMatchObject({ code: 'CONFLICT' });
});

test("it says from the start that an image's files are gone, in the health warnings", async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();

  await saved.host.createTestImage('web');

  await rm(join(saved.host.dataDir, 'images', 'web', 'rootfs.ext4'));

  await saved.host.restartImpd();

  const response = await fetch(`${saved.host.url}/health`);
  const health: unknown = await response.json();

  expect(health).toStrictEqual({
    status: 'ok',
    ready: true,
    warnings: [expect.stringMatching(/^FILES_MISSING: the files of 1 image are missing;/u)],
  });
});

test("it says within a minute that a running host's image lost its files", async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();

  await saved.host.createTestImage('web');

  await rm(join(saved.host.dataDir, 'images', 'web', 'rootfs.ext4'));

  const delayMs = saved.host.tickers.readDelays()['images.files'];

  await saved.host.tickers.fire('images.files');

  const response = await fetch(`${saved.host.url}/health`);
  const health: unknown = await response.json();

  expect({ delayMs, health }).toMatchObject({
    delayMs: 60_000,
    health: {
      warnings: [expect.stringMatching(/^FILES_MISSING: the files of 1 image are missing;/u)],
    },
  });
});

test("it refuses a create from an image whose files are gone, and says that they're gone", async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();

  await saved.host.createTestImage('web');

  await rm(join(saved.host.dataDir, 'images', 'web', 'rootfs.ext4'));

  const creating = saved.host.client.imps.create({ name: 'dev', image: 'web' });

  await expect(creating).rejects.toMatchObject({
    code: 'FILES_MISSING',
    message:
      'the files of image web are missing from this host; make the image again under this name',
  });

  const imps = await saved.host.client.imps.list();

  expect(imps).toStrictEqual([]);
});

test('it records the use of an image in the commit of the create', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();
  const web = await saved.host.createTestImage('web');

  await seedImageLastUsed(saved.host, { atMs: 1000 });

  const log = buildStatementLog(saved.host.db);
  const before = Date.now();

  await saved.host.client.imps.create({ name: 'dev', image: 'web' });

  const artifact = await readImageArtifact(saved.host.db, web.id);

  expect(artifact?.lastUsedAt.getTime()).toBeWithin(before, Date.now() + 1);

  expect(log.readWriteTransaction('imps')).toContainEqual(
    expect.stringMatching(/^update "image_file_metadata" set "last_used_at" = /u),
  );
});

test('it records no use of an image for a create that its own commit refuses', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();
  const web = await saved.host.createTestImage('web');

  await seedImageLastUsed(saved.host, { atMs: 1000 });

  const image = await saved.host.impd.images.resolveCallerImage('web');

  invariant(!isRefused(image));

  // the hold on the disk's files comes after the use in the commit, and there are no such files
  const creating = saved.host.impd.imps.createImp({
    name: 'dev',
    image,
    diskFiles: { id: 'gone', diskBytes: 6 },
  });

  await expect(creating).rejects.toThrow('cannot hold gone');

  const artifact = await readImageArtifact(saved.host.db, web.id);

  expect(artifact?.lastUsedAt).toStrictEqual(new Date(1000));
});

test("it starts an imp after its image's files are gone", async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();

  await saved.host.createTestImage('web');

  await createReadyImp(saved.host.client, { name: 'dev', image: 'web' });

  await saved.host.client.imps.stop({ name: 'dev' });

  await rm(join(saved.host.dataDir, 'images', 'web', 'rootfs.ext4'));

  const started = await saved.host.client.imps.start({ name: 'dev' });

  expect(started.state).toBe('running');
});

test('it starts an imp whose image has gone', async () => {
  const ctx = await setupTest();
  const saved = await ctx.startImageHost();
  const files = await saved.host.createTestImage('saved');

  await saved.host.impd.imps.createImp({
    name: 'dev',
    image: {
      kind: 'absent',
      name: 'removed',
      digest: 'sha256:vanished',
      arch: readHostGuestArch(),
    },
    diskFiles: { id: files.id, diskBytes: 1024 * 1024 },
    start: false,
  });

  const started = await saved.host.client.imps.start({ name: 'dev' });

  expect({ state: started.state, image: started.image }).toStrictEqual({
    state: 'running',
    image: 'removed',
  });
});

test.each([
  { taken: 'agent', holder: 'an alias', code: 'CONFLICT' },
  { taken: 'tools', holder: 'a template', code: 'CONFLICT' },
  { taken: BUILDER_IMAGE, holder: 'impd', code: 'BAD_REQUEST' },
])(
  '#addImage refuses the name $taken, which $holder has, before any builder boots',
  async (row) => {
    const ctx = await setupTest();

    const builder = buildStubImageBuilder({ exported: [], repoDigest: 'sha256:1' });
    const images = ctx.createImagesUnderPressure({ createBuilders: () => builder.builders });

    await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

    await createImage(
      ctx.db,
      buildMockNewImage({ name: 'tools', source: 'imp', sourceImpID: 'imp-1' }),
    );

    await images.updateImageAlias('agent', 'base-1');

    await expect(images.addImage('busybox:1.37', row.taken)).resolves.toMatchObject({
      code: row.code,
    });

    expect(builder.readBoots()).toBe(0);
  },
);

test.each([
  { taken: 'agent', holder: 'an alias', code: 'CONFLICT' },
  { taken: 'tools', holder: 'a template', code: 'CONFLICT' },
  { taken: BUILDER_IMAGE, holder: 'impd', code: 'BAD_REQUEST' },
])(
  '#runContextBuild refuses the name $taken, which $holder has, before any builder boots',
  async (row) => {
    const ctx = await setupTest();

    const tarPath = join(ctx.dataDir, 'context.tar');

    await Bun.write(tarPath, createFilesTar(ctx.dataDir, { Dockerfile: 'FROM scratch\n' }));

    const builder = buildStubImageBuilder({ exported: [], repoDigest: 'sha256:1' });
    const images = ctx.createImagesUnderPressure({ createBuilders: () => builder.builders });

    await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

    await createImage(
      ctx.db,
      buildMockNewImage({ name: 'tools', source: 'imp', sourceImpID: 'imp-1' }),
    );

    await images.updateImageAlias('agent', 'base-1');

    const building = images.runContextBuild(tarPath, row.taken, undefined, {
      signal: new AbortController().signal,
    });

    await expect(building).rejects.toMatchObject({ code: row.code });

    expect(builder.readBoots()).toBe(0);
  },
);
