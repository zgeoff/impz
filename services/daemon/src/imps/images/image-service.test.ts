import { expect, mock, onTestFinished, test } from 'bun:test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand, runStreamed } from '@impz/process-bun';
import { fireNextTimer } from '@impz/shared/test-utils/fire-next-timer';
import { buildStubImageBuilder } from '@impz/testing/stand-in/images/build-stub-image-builder';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import { hookSQLiteStatements } from '@zgeoff/mcp-auth/testing';
import { updateEnv, waitFor } from '@zgeoff/testing';
import { createFakeClock } from '@zgeoff/testing/clock';
import { loadConfig } from '../../config';
import {
  createImage,
  listImages,
  readImageByName,
  updateImagePin,
} from '../../platform/db/create-image';
import { createImp } from '../../platform/db/list-imps';
import { readImageByAlias } from '../../platform/db/read-image-by-alias';
import { requireLiveCredential } from '../../platform/db/require-live-credential';
import { writeArtifactHold } from '../../platform/db/write-artifact-hold';
import { startRealTimer } from '../../platform/process/start-real-timer';
import { writeTokenRecord } from '../../services/access/storage/list-token-records';
import { buildMockPrincipal } from '../../test-utils/identity/build-mock-principal';
import { buildMockTokenRecord } from '../../test-utils/identity/build-mock-token-record';
import { buildMockNewImage } from '../../test-utils/imps/build-mock-new-image';
import { buildMockNewImp } from '../../test-utils/imps/build-mock-new-imp';
import { createFilesTar } from '../../test-utils/imps/create-files-tar';
import { createStubOciFetch } from '../../test-utils/imps/create-stub-oci-fetch';
import { buildQueryGate } from '../../test-utils/platform/build-query-gate';
import { buildStatementLog } from '../../test-utils/platform/build-statement-log';
import { captureImpdLogs } from '../../test-utils/platform/capture-impd-logs';
import { seedImageAlias } from '../../test-utils/platform/seed-image-alias';
import { seedImageLastUsed } from '../../test-utils/platform/seed-image-last-used';
import { seedRemovedImageAliases } from '../../test-utils/platform/seed-removed-image-aliases';
import { buildStubStoragePressure } from '../../test-utils/vm/build-stub-storage-pressure';
import { createImageArtifactDeps } from '../../test-utils/vm/create-image-artifact-deps';
import { readStoredArtifactKeys } from '../../test-utils/vm/read-stored-artifact-keys';
import { runArtifactRetention } from '../../test-utils/vm/run-artifact-retention';
import { countTreeBytes } from '../../vm/storage/count-tree-bytes';
import { createXfsBackend } from '../../vm/storage/create-xfs-backend';
import { createDiskBudget } from '../../vm/storage/disk-budget';
import { createStorageGate } from '../../vm/storage/storage-gate';
import { BUILDER_IMAGE } from './builders/create-builders';
import { createImageService } from './image-service';
import { createTarStarter } from './rootfs/create-tar-starter';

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

  const images = createImageService({
    ...artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({ IMP_DATA_DIR: dataDir }),
    db,
    storage,
    storageGate: createStorageGate(),
    diskBudget,
    readBuilders: () => null,
    clock: { now: () => 5000 },
  });

  const readLastUses = async () => {
    const rows = await db
      .selectFrom('artifacts')
      .innerJoin('artifact_tags', 'artifact_tags.artifact_id', 'artifacts.id')
      .select(['artifact_tags.name', 'artifacts.last_used_at'])
      .where('artifact_tags.alias_of', 'is', null)
      .orderBy('artifact_tags.name')
      .execute();

    return rows.map((row) => ({ name: row.name, lastUsedAt: row.last_used_at }));
  };

  return {
    dataDir,
    db,
    readLastUses,
    storage,
    diskBudget,
    artifactDeps,
    images,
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
      storageGate: createStorageGate(),
      diskBudget: ctx.diskBudget,
      readBuilders: () => null,
    });

    const adding = images.addImage(ref, 'x');

    await expect(adding).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `invalid image reference ${JSON.stringify(ref)}`,
    });
  },
);

test('#runImageBuild refuses a context path that docker could read as a flag', async () => {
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  const building = images.runImageBuild('--file=/etc/passwd', 'x');

  await expect(building).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: 'build context "--file=/etc/passwd" is not an absolute path',
  });
});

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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  const ensuring = images.ensureBuilderImage();

  await expect(ensuring).rejects.toThrow('MANIFEST_UNKNOWN');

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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  const ensuring = images.ensureBuilderImage();

  await expect(ensuring).rejects.toMatchObject({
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  const ensuring = images.ensureBuilderImage();

  await expect(ensuring).rejects.toMatchObject({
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
    runStreamed: () => Promise.reject(new Error('the registry hung up')),
  });

  await expect(images.ensureBuilderImage()).rejects.toMatchObject({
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  await expect(images.ensureBuilderImage()).rejects.toMatchObject({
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  const ensuring = images.ensureBuilderImage();

  await waitFor(() => {
    expect(ociFetch.readStalledPIDs()).toHaveLength(1);
  });

  fireNextTimer(timers);

  await expect(ensuring).rejects.toMatchObject({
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  await expect(images.ensureBuilderImage()).rejects.toMatchObject({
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  await expect(images.ensureBuilderImage()).rejects.toMatchObject({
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  await expect(images.ensureBuilderImage()).rejects.toMatchObject({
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

test('#addImage answers SERVICE_UNAVAILABLE while the builders are not up', async () => {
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  const adding = images.addImage('busybox:1.37', 'x');

  await expect(adding).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'impd is starting; try again',
  });
});

test('#buildImageFromContext answers SERVICE_UNAVAILABLE while the builders are not up', async () => {
  const ctx = await setupTest();

  const contextDir = join(ctx.dataDir, 'context');
  const tarPath = join(ctx.dataDir, 'context.tar');

  mkdirSync(contextDir);
  writeFileSync(join(contextDir, 'Dockerfile'), 'FROM scratch\n');

  Bun.spawnSync(['tar', '-C', contextDir, '-cf', tarPath, 'Dockerfile']);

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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  const building = images.buildImageFromContext(tarPath, 'web', undefined, {
    signal: new AbortController().signal,
  });

  await expect(building).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'impd is starting; try again',
  });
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  const adding = images.addImage('busybox:latest', BUILDER_IMAGE);

  await expect(adding).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: `the image name ${BUILDER_IMAGE} is impd's, for its image builders; pick another`,
  });
});

test('#buildImageFromContext refuses the name imp-builder, which is impd’s', async () => {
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  const building = images.buildImageFromContext('/nowhere.tar', BUILDER_IMAGE, undefined, {
    signal: new AbortController().signal,
  });

  await expect(building).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: `the image name ${BUILDER_IMAGE} is impd's, for its image builders; pick another`,
  });
});

test('#runImageBuild refuses a context that is not on the impd host', async () => {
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  const building = images.runImageBuild(join(ctx.dataDir, 'no-such-dir'), 'x');

  await expect(building).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringContaining('does not exist on the impd host'),
  });
});

test('#runImageBuild refuses a context on the impd host with no Dockerfile', async () => {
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  const building = images.runImageBuild(ctx.dataDir, 'x');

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

  const images = createImageService({
    ...ctx.artifactDeps,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir, IMP_BUILD_CONTEXT_MAX_MIB: '1' }),
    db: ctx.db,
    storage: ctx.storage,
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => builder.builders,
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => builder.builders,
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-1111111', digest: 'sha256:1' }));
  await seedImageLastUsed(ctx, { atMs: 0 });

  await expect(images.addImage('--help', 'x')).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  const remaining = await listImages(ctx.db);

  expect(remaining).toStrictEqual([]);
});

test('#runImageBuild evicts an old image under storage pressure, even when the build fails', async () => {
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-1111111', digest: 'sha256:1' }));
  await seedImageLastUsed(ctx, { atMs: 0 });

  await expect(images.runImageBuild('--file=/etc/passwd', 'x')).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });

  const remaining = await listImages(ctx.db);

  expect(remaining).toStrictEqual([]);
});

test('#buildImageFromContext evicts an old image under storage pressure, even when the build fails', async () => {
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-1111111', digest: 'sha256:1' }));
  await seedImageLastUsed(ctx, { atMs: 0 });

  await expect(
    images.buildImageFromContext('/nowhere.tar', BUILDER_IMAGE, undefined, {
      signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  await expect(
    images.updateImagePin('missing', { isPinned: true, subject: 'tester' }, null),
  ).rejects.toMatchObject({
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  await expect(
    images.updateImagePin('missing', { isPinned: true, subject: 'tester' }, 'ghcr.io/acme/'),
  ).rejects.toMatchObject({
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  await expect(
    images.updateImagePin('acme-x', { isPinned: true, subject: 'tester' }, 'ghcr.io/acme/'),
  ).rejects.toMatchObject({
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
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

  expect(image.name).toBe('web-1111111');
  expect(remaining.map((kept) => kept.name)).toStrictEqual(['web-1111111']);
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-v1', digest: 'sha256:1' }));
  await updateImagePin(ctx.db, 'web-v1', { isPinned: true, subject: 'cli:owner' });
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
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
    storageGate: {
      ...createStorageGate(),
      join: async (task) => {
        await updateImagePin(ctx.db, 'web-v1', { isPinned: true, subject: 'cli:owner' });

        return task();
      },
    },
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-v1', digest: 'sha256:1' }));
  await seedImageLastUsed(ctx, { atMs: 0 });

  await images.runImageEviction();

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
    storageGate: {
      ...createStorageGate(),
      join: () => Promise.reject(new Error('the write failed')),
    },
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-v1', digest: 'sha256:1' }));
  await seedImageLastUsed(ctx, { atMs: 0 });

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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  await images.runImageEviction();

  expect(lines).toStrictEqual(['ERROR impd.image image eviction: the pool is gone']);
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  const resolving = images.resolveImage('missing');

  await expect(resolving).rejects.toMatchObject({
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  const resolving = images.resolveImage();

  await expect(resolving).rejects.toMatchObject({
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
  });

  const removing = images.removeImage('missing');

  await expect(removing).rejects.toMatchObject({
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

test('#removeImage keeps the files of an image that an imp holds after its last name goes, until the imp lets go', async () => {
  const ctx = await setupTest();

  await Bun.write(join(ctx.dataDir, 'images', 'dddd', 'rootfs.ext4'), 'rootfs');

  const web = await createImage(ctx.db, buildMockNewImage({ name: 'web', digest: 'sha256:dddd' }));
  const rootfs = await ctx.storage.openPart(web.storageKey, 'disk');

  const artifacts = ctx.artifactDeps.findArtifacts();

  await artifacts.holdArtifact(web.id, { holder: 'imp:imp-a' });
  await ctx.images.removeImage('web');

  await runArtifactRetention(ctx);

  const keptWhileHeld = existsSync(rootfs);

  await artifacts.releaseArtifact(web.id, { holder: 'imp:imp-a' });

  await runArtifactRetention(ctx);

  expect(keptWhileHeld).toBeTrue();
  expect(existsSync(rootfs)).toBeFalse();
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

  await expect(ctx.images.resolveImage('agent')).rejects.toMatchObject({
    code: 'NOT_FOUND',
    message: 'image agent not found',
  });
});

test('#resolveImage answers NOT_FOUND for an alias that was removed', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');
  await ctx.images.removeImageAlias('agent');

  await expect(ctx.images.resolveImage('agent')).rejects.toMatchObject({ code: 'NOT_FOUND' });
});

test('#updateImageAlias moving an alias changes later creates and leaves existing imps', async () => {
  const ctx = await setupTest();
  const older = await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));
  const newer = await createImage(ctx.db, buildMockNewImage({ name: 'base-2' }));

  await ctx.images.updateImageAlias('agent', 'base-1');

  const before = await ctx.images.resolveImage('agent');

  await ctx.images.updateImageAlias('agent', 'base-2');

  const after = await ctx.images.resolveImage('agent');

  expect([before.id, after.id]).toStrictEqual([older.id, newer.id]);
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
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
    storageGate: createStorageGate(),
    diskBudget: ctx.diskBudget,
    readBuilders: () => null,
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

  await expect(ctx.images.updateImageAlias('base-2', 'base-1')).rejects.toMatchObject({
    code: 'CONFLICT',
  });
});

test('#updateImageAlias answers NOT_FOUND for an image that does not exist', async () => {
  const ctx = await setupTest();

  await expect(ctx.images.updateImageAlias('agent', 'missing')).rejects.toMatchObject({
    code: 'NOT_FOUND',
    message: 'image missing not found',
  });
});

test('#updateImageAlias answers NOT_FOUND for an image that is an alias', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');

  await expect(ctx.images.updateImageAlias('stable', 'agent')).rejects.toMatchObject({
    code: 'NOT_FOUND',
  });
});

test('#removeImageAlias answers NOT_FOUND for an alias that does not exist', async () => {
  const ctx = await setupTest();

  await expect(ctx.images.removeImageAlias('agent')).rejects.toMatchObject({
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
    requireLiveCredential(queries, caller, Date.now()),
  );

  await expect(removing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const found = await readImageByAlias(ctx.db, 'agent');

  expect(found?.name).toBe('base-1');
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
    requireLiveCredential(queries, caller, Date.now()),
  );

  expect(log.readWriteTransaction('artifact_tags').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#removeImage refuses a caller whose token row is gone, and keeps the image', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'web' }));

  const caller = buildMockPrincipal({ credentialId: 'gone', revokedBy: ['gone'] });

  const removing = ctx.images.removeImage('web', (queries = ctx.db) =>
    requireLiveCredential(queries, caller, Date.now()),
  );

  await expect(removing).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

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
    requireLiveCredential(queries, caller, Date.now()),
  );

  expect(log.readWriteTransaction('artifact_tags').slice(0, 2)).toStrictEqual([
    'begin',
    expect.stringMatching(/^select \* from "tokens" where "id" in/u),
  ]);
});

test('#addImage refuses a name an alias holds, before any pull', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');

  await expect(ctx.images.addImage('busybox', 'agent')).rejects.toMatchObject({ code: 'CONFLICT' });
});

test('#buildImageFromContext refuses a name an alias holds, before any build', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');

  const building = ctx.images.buildImageFromContext('/missing.tar', 'agent', undefined, {
    signal: new AbortController().signal,
  });

  await expect(building).rejects.toMatchObject({ code: 'CONFLICT' });
});

test('#removeImage refuses an image an alias points at, and names the alias', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('stable', 'base-1');
  await ctx.images.updateImageAlias('agent', 'base-1');

  const removing = ctx.images.removeImage('base-1');

  await expect(removing).rejects.toMatchObject({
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
    expect.stringMatching(/^select "artifact_id", "alias_of" from "artifact_tags"/u),
    expect.stringMatching(/^update "artifacts" set "last_used_at" = max\(/u),
    expect.stringMatching(/^select "artifacts"\."id"/u),
    'commit',
  ]);
});

test('#resolveImage answers NOT_FOUND for an alias removed between the image lookup and the alias lookup', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('agent', 'base-1');

  hookSQLiteStatements(ctx.db.sqlite, (statement) => {
    if (statement.startsWith('select "artifact_id", "alias_of" from "artifact_tags"')) {
      seedRemovedImageAliases(ctx);
    }
  });

  await expect(ctx.images.resolveImage('agent')).rejects.toMatchObject({
    code: 'NOT_FOUND',
    message: 'image agent not found',
  });
});

test('#addImage refuses a name derived from its ref when an alias holds it, before any pull', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias('busybox', 'base-1');

  await expect(ctx.images.addImage('busybox:1.37')).rejects.toMatchObject({ code: 'CONFLICT' });
});

test('#ensureBuilderImage refuses before any pull when an alias holds the builder image name', async () => {
  const ctx = await setupTest();

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await ctx.images.updateImageAlias(BUILDER_IMAGE, 'base-1');

  await expect(ctx.images.ensureBuilderImage()).rejects.toMatchObject({ code: 'CONFLICT' });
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

  await expect(ctx.images.removeImage('base-1')).rejects.toMatchObject({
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

  await expect(ctx.images.removeImage('base-1')).rejects.toMatchObject({ code: 'CONFLICT' });
});
