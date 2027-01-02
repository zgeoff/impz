import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommand, runStreamed } from '@impz/process-bun';
import { runChecked } from '@impz/shared/commands/run-checked';
import { buildStubAnswerQueue } from '@impz/shared/test-utils/build-stub-answer-queue';
import { readImpEnv } from '@impz/shared/test-utils/read-imp-env';
import { createReadyImp } from '@impz/testing/stand-in/create-ready-imp';
import type { StubAnswer } from '@impz/testing/stand-in/images/build-stub-guest';
import { buildStubImageBuilder } from '@impz/testing/stand-in/images/build-stub-image-builder';
import { startTestImpd } from '@impz/testing/stand-in/start-test-impd';
import { updateEnv, waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { loadConfig } from '../../../config';
import { createClaims } from '../../../core/claims/create-claims';
import { createDiskBudget } from '../../../core/files/disk-budget';
import { listImps } from '../../../core/rows/list-imps';
import { isRefused } from '../../../core/tables/refused';
import { createImageBuilders } from '../../../impd/create-image-builders';
import { createImageService as createImages } from '../../../impd/create-image-service';
import { createImage, listImages, readImageByName } from '../../../impd/images/create-image';
import { startRealTimer } from '../../../platform/process/start-real-timer';
import { captureImpdLogs } from '../../../test-utils/platform/capture-impd-logs';
import { seedAwakeUntil } from '../../../test-utils/platform/seed-awake-until';
import { seedImageLastUsed } from '../../../test-utils/platform/seed-image-last-used';
import { buildIdleBuilders } from '../../../test-utils/services/build-idle-builders';
import { buildMockNewImage } from '../../../test-utils/services/build-mock-new-image';
import { createBuilderImage } from '../../../test-utils/services/create-builder-image';
import { createFilesTar } from '../../../test-utils/services/create-files-tar';
import { createStubDockerCli } from '../../../test-utils/services/create-stub-docker-cli';
import { createStubImageMkfs } from '../../../test-utils/services/create-stub-image-mkfs';
import { createStubOciFetch } from '../../../test-utils/services/create-stub-oci-fetch';
import { buildStubStoragePressure } from '../../../test-utils/vm/build-stub-storage-pressure';
import { readStoredArtifactKeys } from '../../../test-utils/vm/read-stored-artifact-keys';
import { runArtifactRetention } from '../../../test-utils/vm/run-artifact-retention';
import { buildImagePaths } from '../../../vm/storage/build-imp-paths';
import { countTreeBytes } from '../../../vm/storage/count-tree-bytes';
import { buildCredentialGoneRefusal } from '../../access/build-credential-gone-refusal';
import { BUILDER_IMAGE } from '../constants';
import { createTarStarter } from '../rootfs/create-tar-starter';

type TestImageDeps = Omit<Parameters<typeof createImages>[0], 'writeArtifact'>;

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const dataDir = await mkdtemp(join(tmpdir(), 'image-adds-'));

  stack.defer(() => rm(dataDir, { recursive: true, force: true }));

  const docker = createStubDockerCli({ directory: dataDir });
  const ociFetch = createStubOciFetch({ directory: dataDir });

  // the host's pool of 2 MiB pages, empty until a test sizes it
  const hugePool = { totalMib: 0, freeMib: 0 };

  updateEnv('PATH', docker.path);

  const harness = await startTestImpd(stack, {
    dataDir,
    env: readImpEnv(),
    readHugePagePool: () => ({ ...hugePool }),

    cloneDisk: async (source, target) => {
      await runChecked(['cp', '--sparse=always', source, target], {}, runCommand);
    },
  });

  return Object.assign(harness, {
    stack,
    docker,
    ociFetch,
    hugePool,
    lines: captureImpdLogs(),
    createImages: (deps: TestImageDeps) =>
      createImages({
        ...deps,
        writeArtifact: harness.impd.writeImageArtifact,
      }),
  });
}

test('it adds an image through a builder for one platform, with no host engine call', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const resolved: string[] = [];

  const image = await images.addImage('busybox', 'box', {
    onResolved: (reference) => {
      resolved.push(reference);
    },
  });

  const imps = await listImps(ctx.db);

  const stored = readStoredArtifactKeys(ctx.dataDir);

  expect(image).toStrictEqual({
    id: expect.toBeString(),
    name: 'box',
    ref: 'busybox',
    digest: `sha256:${'b'.repeat(64)}`,
    receivedDigest: null,
    source: 'oci',
    sourceImpID: null,
    sizeBytes: expect.toBeNumber(),
    createdAt: expect.toBeValidDate(),
    arch: config.guestArch,
    isPinned: false,
    storageKey: expect.stringMatching(/^saved-/u),
  });

  expect(resolved).toStrictEqual([`busybox@sha256:${'b'.repeat(64)}`]);

  invariant(!isRefused(image));

  const diskPath = await ctx.storage.openPart(image.storageKey, 'disk');

  expect(existsSync(diskPath)).toBeTrue();
  expect(ctx.docker.readCalls()).toStrictEqual([]);
  expect(stored).toStrictEqual([image.storageKey]);
  expect(imps).toStrictEqual([]);

  expect(builder.guest.runs.map((run) => run.argv.slice(1).join(' '))).toIncludeAllMembers([
    'pull --quiet --platform linux/amd64 busybox:latest',
    'tag busybox:latest imp-build:latest',
  ]);

  expect(ctx.lines).toContainEqual(
    expect.toStartWith(
      `INFO impd.image image add box: busybox:latest for linux/amd64 (busybox@sha256:${'b'.repeat(64)}), digest ${image.digest}; pull=`,
    ),
  );
});

test('it makes a new image of a name that is added again with the same digest', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const first = await images.addImage('busybox', 'box');
  const second = await images.addImage('busybox', 'box');

  invariant(!isRefused(first) && !isRefused(second));

  const current = await readImageByName(ctx.db, 'box');

  expect(second.digest).toBe(first.digest);
  expect(second.id).not.toBe(first.id);
  expect(current?.id).toBe(second.id);
});

test('it logs the pull and image times of an add on its clock', async () => {
  const ctx = await setupTest();

  const config = loadConfig({ IMP_DATA_DIR: ctx.dataDir });
  const times = buildStubAnswerQueue([900, 1000, 1300, 1600, 1900]);

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
    clock: { now: times.next },
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const image = await images.addImage('busybox', 'box');

  invariant(!isRefused(image));

  expect(ctx.lines).toContain(
    `INFO impd.image image add box: busybox:latest for linux/amd64 (busybox@sha256:${'b'.repeat(64)}), digest ${image.digest}; pull=300ms image=600ms`,
  );
});

test('it adds an image through a builder, with no host engine call, under a leftover IMP_BUILD_ISOLATION=host', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
    IMP_BUILD_ISOLATION: 'host',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const image = await images.addImage('busybox', 'box');

  invariant(!isRefused(image));

  const diskPath = await ctx.storage.openPart(image.storageKey, 'disk');

  expect(existsSync(diskPath)).toBeTrue();
  expect(ctx.docker.readCalls()).toStrictEqual([]);

  expect(builder.guest.runs.map((run) => run.argv.slice(1).join(' '))).toContain(
    'pull --quiet --platform linux/amd64 busybox:latest',
  );
});

test('it records the digest of the platform manifest an index names for the builders platform', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    manifest: {
      stdout: JSON.stringify({
        schemaVersion: 2,
        manifests: [
          { digest: `sha256:${'a'.repeat(64)}`, platform: { os: 'linux', architecture: 'amd64' } },
          { digest: `sha256:${'e'.repeat(64)}`, platform: { os: 'linux', architecture: 'arm64' } },
        ],
      }),
    },
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const image = await images.addImage('busybox', 'box');

  expect(image).toMatchObject({ digest: `sha256:${'a'.repeat(64)}` });
});

test('it keeps the hash of the export when the builder cannot read the manifest', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    manifest: { stderr: 'unauthorized' },
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const image = await images.addImage('busybox', 'box');

  expect(image).toMatchObject({ digest: expect.toStartWith('imp-build-') });
});

test('it returns a failed pull in the builder as the client error', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => ({ code: 1, stderr: 'Error response from daemon: manifest unknown' }),
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  await expect(images.addImage('busybox:nope', 'box')).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message:
      'the pull of busybox:nope in the builder failed: Error response from daemon: manifest unknown',
  });
});

test("it returns a registry's refusal of a pull in the builder as the client error", async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => ({
      code: 1,
      stderr:
        'Error response from daemon: pull access denied for private.test/x, repository does not exist or may require docker login: denied: requested access to the resource is denied',
    }),
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  await expect(images.addImage('private.test/x:1', 'box')).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringContaining('requested access to the resource is denied'),
  });
});

test('it leaves no builder, row or work directory after a failed pull', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => ({ code: 1, stderr: 'Error response from daemon: manifest unknown' }),
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const adding = images.addImage('busybox:nope', 'box');

  await expect(adding).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message:
      'the pull of busybox:nope in the builder failed: Error response from daemon: manifest unknown',
  });

  const imps = await listImps(ctx.db);
  const box = await readImageByName(ctx.db, 'box');

  const stored = readStoredArtifactKeys(ctx.dataDir);

  expect(imps).toStrictEqual([]);
  expect(box).toBe(undefined);
  expect(stored).toStrictEqual([]);
  expect(ctx.docker.readCalls()).toStrictEqual([]);
});

test('it refuses an export over IMP_BUILD_IMAGE_MAX_MIB', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
    IMP_BUILD_IMAGE_MAX_MIB: '1',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { big: 'x'.repeat(2 * 1024 ** 2) })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  await expect(images.addImage('busybox:1.37', 'box')).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringContaining('IMP_BUILD_IMAGE_MAX_MIB'),
  });
});

test('it leaves no builder, row or work directory after an export over the limit', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
    IMP_BUILD_IMAGE_MAX_MIB: '1',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { big: 'x'.repeat(2 * 1024 ** 2) })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const adding = images.addImage('busybox:1.37', 'box');

  await expect(adding).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringContaining('IMP_BUILD_IMAGE_MAX_MIB'),
  });

  const imps = await listImps(ctx.db);
  const box = await readImageByName(ctx.db, 'box');

  const stored = readStoredArtifactKeys(ctx.dataDir);

  expect(imps).toStrictEqual([]);
  expect(box).toBe(undefined);
  expect(stored).toStrictEqual([]);
});

test("it changes no host file through an added image's image.json link", async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const canary = join(ctx.dataDir, 'canary');
  const tree = join(ctx.dataDir, 'linked-tree');

  await writeFile(canary, "the host's\n");
  await mkdir(join(tree, 'etc', 'imp'), { recursive: true });

  symlinkSync(canary, join(tree, 'etc', 'imp', 'image.json'));

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', tree, '-c', '.']).stdout],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  await images.addImage('busybox:1.37', 'box');

  const content = await readFile(canary, 'utf8');

  expect(content).toBe("the host's\n");
});

test('it ends the pull in the builder, and the builder, when the client goes', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const pulling = Promise.withResolvers<null>();
  const never = Promise.withResolvers<StubAnswer>();

  const builder = buildStubImageBuilder({
    exported: [],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: () => {
      pulling.resolve(null);

      return never.promise;
    },
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const client = new AbortController();

  const adding = images.addImage('busybox:1.37', 'box', { signal: client.signal });

  await pulling.promise;

  client.abort(new Error('the client went'));

  await expect(adding).rejects.toThrowWithMessage(Error, 'the client went');

  const imps = await listImps(ctx.db);
  const box = await readImageByName(ctx.db, 'box');

  expect(builder.guest.runs.find((run) => run.argv[1] === 'pull')?.closed).toBe(true);
  expect(imps).toStrictEqual([]);
  expect(box).toBe(undefined);
});

test.each([
  [
    '203.0.113.5:5000/x:1',
    'image 203.0.113.5:5000/x:1: registry 203.0.113.5:5000 is an IP address',
  ],
  ['localhost:5000/x:1', "image localhost:5000/x:1: registry localhost:5000 is the host's own"],
  ['registry.localhost/x:1', "registry registry.localhost is the host's own"],

  ['[2001:db8::1]:5000/x:1', 'invalid image reference'],
])('it refuses %s before any builder boots', async (ref, problem) => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'b'.repeat(64)}` });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  await expect(images.addImage(ref, 'box')).resolves.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringContaining(problem),
  });

  const imps = await listImps(ctx.db);

  expect(builder.guest.runs).toStrictEqual([]);
  expect(imps).toStrictEqual([]);
  expect(ctx.docker.readCalls()).toStrictEqual([]);
});

test('it fails the add of a builder the governor refuses, with no host engine call', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '32768',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'b'.repeat(64)}` });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const answer = await images.addImage('busybox:1.37', 'box');

  expect(answer).toMatchObject({
    kind: 'refused',
    code: 'RAM_BUDGET_EXCEEDED',
    message: expect.toInclude('is larger than the whole RAM budget (16384 MiB)'),
  });

  const box = await readImageByName(ctx.db, 'box');

  expect(builder.guest.runs).toStrictEqual([]);
  expect(box).toBe(undefined);
  expect(ctx.docker.readCalls()).toStrictEqual([]);
});

test('it boots an elastic builder on transparent huge pages, not the pool, when the free huge page pool is smaller than the build', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const ctx = await setupTest();

  Object.assign(ctx.hugePool, { totalMib: 4096, freeMib: 256 });

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_MAX_MEMORY_MIB: '1024',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const image = await images.addImage('busybox', 'box');

  invariant(!isRefused(image));

  const diskPath = await ctx.storage.openPart(image.storageKey, 'disk');

  expect(existsSync(diskPath)).toBeTrue();

  expect(
    ctx.fake.bootPlans.map((plan) => ({
      memoryMib: plan.memoryMib,
      maxMemoryMib: plan.maxMemoryMib,
      hugePages: plan.hugePages,
    })),
  ).toStrictEqual([{ memoryMib: 512, maxMemoryMib: 1024, hugePages: 'Transparent' }]);
});

test('it boots a fixed builder on the huge page pool with no IMP_BUILD_MAX_MEMORY_MIB, and fails the add the free pool cannot hold', async () => {
  updateEnv('IMP_HUGE_PAGES', '2M');

  const ctx = await setupTest();

  Object.assign(ctx.hugePool, { totalMib: 4096, freeMib: 256 });

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'b'.repeat(64)}` });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const answer = await images.addImage('busybox', 'box');

  expect(answer).toMatchObject({
    kind: 'refused',
    code: 'RAM_BUDGET_EXCEEDED',
    message: expect.toInclude('not enough 2 MiB pages'),
  });

  expect(builder.guest.runs).toStrictEqual([]);
  expect(ctx.fake.bootPlans).toBeEmpty();
});

test('it adds an image whose name matches IMP_PRIORITY_IMPS from the RAM kept for priority imps', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '2048');
  updateEnv('IMP_BOOT_RESERVE_PERCENT', '100');
  updateEnv('IMP_PRIORITY_RAM_MIB', '512');
  updateEnv('IMP_PRIORITY_IMPS', 'chat-*');

  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'agent-a', memoryMib: 768 });
  await createReadyImp(ctx.client, { name: 'agent-b', memoryMib: 768 });

  const heldAgentA = await ctx.client.imps.get({ name: 'agent-a' });

  await seedAwakeUntil(ctx.impd.tableCore, heldAgentA.id, ctx.now() + 600_000);

  const heldAgentB = await ctx.client.imps.get({ name: 'agent-b' });

  await seedAwakeUntil(ctx.impd.tableCore, heldAgentB.id, ctx.now() + 600_000);

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const image = await images.addImage('busybox', 'chat-notes');

  expect(image).toStrictEqual({
    id: expect.toBeString(),
    name: 'chat-notes',
    ref: 'busybox',
    digest: `sha256:${'b'.repeat(64)}`,
    receivedDigest: null,
    source: 'oci',
    sourceImpID: null,
    sizeBytes: expect.toBeNumber(),
    createdAt: expect.toBeValidDate(),
    arch: config.guestArch,
    isPinned: false,
    storageKey: expect.stringMatching(/^saved-/u),
  });
});

test('it refuses with RAM_BUDGET_EXCEEDED the add of an image outside IMP_PRIORITY_IMPS when only the kept RAM is left', async () => {
  updateEnv('IMP_RAM_BUDGET_MIB', '2048');
  updateEnv('IMP_BOOT_RESERVE_PERCENT', '100');
  updateEnv('IMP_PRIORITY_RAM_MIB', '512');
  updateEnv('IMP_PRIORITY_IMPS', 'chat-*');

  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  await ctx.createTestImage('ubuntu');

  await createReadyImp(ctx.client, { name: 'agent-a', memoryMib: 768 });
  await createReadyImp(ctx.client, { name: 'agent-b', memoryMib: 768 });

  const heldAgentA = await ctx.client.imps.get({ name: 'agent-a' });

  await seedAwakeUntil(ctx.impd.tableCore, heldAgentA.id, ctx.now() + 600_000);

  const heldAgentB = await ctx.client.imps.get({ name: 'agent-b' });

  await seedAwakeUntil(ctx.impd.tableCore, heldAgentB.id, ctx.now() + 600_000);

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'b'.repeat(64)}` });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const answer = await images.addImage('busybox', 'box');

  expect(answer).toMatchObject({ kind: 'refused', code: 'RAM_BUDGET_EXCEEDED' });
});

test('it refuses with DISK_FULL the add of an image that the disk has no room for', async () => {
  const ctx = await setupTest();

  const config = loadConfig({ IMP_DATA_DIR: ctx.dataDir });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: createDiskBudget({
      storage: buildStubStoragePressure({
        usedBytes: 96 * 1024 ** 3,
        availableBytes: 4 * 1024 ** 3,
      }),
      reserveBytes: 5 * 1024 ** 3,
    }),
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const answer = await images.addImage('busybox', 'box');

  expect(answer).toStrictEqual({
    kind: 'refused',
    code: 'DISK_FULL',
    message: expect.toStartWith('not enough free disk: 4.0 GiB free'),
    data: {
      availableBytes: 4 * 1024 ** 3,
      reserveBytes: 5 * 1024 ** 3,
      requestedBytes: expect.toBePositive(),
    },
  });
});

test('it fails the add with SERVICE_UNAVAILABLE when the registry cannot give the builder image', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'b'.repeat(64)}` });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  await expect(images.addImage('busybox:1.37', 'box')).resolves.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: expect.stringContaining(`impd cannot add its builder image ${config.build.image}`),
  });
});

test('it asks the registry only for the builder image config when it cannot give it', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'b'.repeat(64)}` });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const adding = images.addImage('busybox:1.37', 'box');

  await expect(adding).resolves.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

  const imps = await listImps(ctx.db);

  expect(ctx.ociFetch.readCalls()).toStrictEqual([`config ${config.build.image}`]);
  expect(builder.guest.runs).toStrictEqual([]);
  expect(imps).toStrictEqual([]);
});

test('it adds a bumped IMP_BUILD_IMAGE once, by its digest, and moves the row', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createImage(
    ctx.db,
    buildMockNewImage({ name: BUILDER_IMAGE, ref: 'ghcr.io/zgeoff/imp-base:0.1.0' }),
  );

  createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'f'.repeat(64)}`,
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
      },
    ],
  });

  const builder = buildStubImageBuilder({ exported: [], repoDigest: 'sha256:1' });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  await images.ensureBuilderImage();
  await images.ensureBuilderImage();

  const row = await readImageByName(ctx.db, BUILDER_IMAGE);

  expect(row?.ref).toStrictEqual(config.build.image);
  expect(row?.digest).toStrictEqual(`sha256:${'f'.repeat(64)}`);

  expect(ctx.ociFetch.readCalls()).toStrictEqual([
    `config ${config.build.image}`,
    `export ${config.build.image.split('@')[0]}@sha256:${'f'.repeat(64)}`,
  ]);
});

test('it boots its builder from an idle builder image that an eviction reaches before the builder has it', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
    IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
    IMP_IMAGE_EVICT_LOW_PERCENT: '60',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  await ctx.createTestImage('idle');

  await seedImageLastUsed(ctx, { atMs: 0 });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: { ...ctx.storage, ...buildStubStoragePressure({ usedBytes: 85, availableBytes: 15 }) },
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: async (signal) => {
      const missing = await images.ensureBuilderImage(signal);

      await images.runImageEviction();

      return missing;
    },
  });

  await images.addImage('busybox', 'box');

  const remaining = await listImages(ctx.db);

  expect(remaining.map((image) => image.name).toSorted()).toStrictEqual(['box', BUILDER_IMAGE]);
});

test('#ensureBuilderImage fetches the builder image again when its files are gone', async () => {
  const ctx = await setupTest();

  const config = loadConfig({ IMP_DATA_DIR: ctx.dataDir });

  const lost = await createBuilderImage({
    db: ctx.db,
    dataDir: ctx.dataDir,
    ref: config.build.image,
  });

  await rm(buildImagePaths(ctx.dataDir, lost.digest).rootfs);

  createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'f'.repeat(64)}`,
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
      },
    ],
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  await images.ensureBuilderImage();

  const fetched = await readImageByName(ctx.db, BUILDER_IMAGE);

  invariant(fetched);

  const disk = await ctx.storage.readPartState(fetched.storageKey, 'disk');

  expect({ isNew: fetched.id !== lost.id, disk }).toStrictEqual({ isNew: true, disk: 'present' });
});

test('it keeps the image of a builder that has run for longer than an hour', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
    IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
    IMP_IMAGE_EVICT_LOW_PERCENT: '60',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  await ctx.createTestImage('idle');

  const builder = buildStubImageBuilder({ exported: [], repoDigest: 'sha256:1' });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: { ...ctx.storage, ...buildStubStoragePressure({ usedBytes: 85, availableBytes: 15 }) },
    diskBudget: ctx.impd.diskBudget,
    createBuilders: buildIdleBuilders,
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const signal = new AbortController().signal;

  const remaining = await builders.withBuilder({ signal, imageName: 'box' }, async () => {
    await seedImageLastUsed(ctx, { atMs: 0 });

    await images.runImageEviction();

    return listImages(ctx.db);
  });

  expect(remaining).toMatchObject([{ name: BUILDER_IMAGE }]);
});

test('it seeds the default image at first start through a builder', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'f'.repeat(64)}`,
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
      },
    ],
  });

  const pulls: (readonly string[])[] = [];

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: (run) => {
      pulls.push(run.argv);

      return {};
    },
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  await images.addDefaultImage();

  const seeded = await readImageByName(ctx.db, 'ubuntu');

  const image = config.build.image;

  expect(seeded?.ref).toBe('mirror.gcr.io/library/ubuntu:24.04');

  expect(pulls).toStrictEqual([
    [
      'docker',
      'pull',
      '--quiet',
      '--platform',
      'linux/amd64',
      'mirror.gcr.io/library/ubuntu:24.04',
    ],
  ]);

  expect(ctx.ociFetch.readCalls()).toStrictEqual([
    `config ${image}`,
    `export ${image.split('@')[0]}@sha256:${'f'.repeat(64)}`,
  ]);
});

test('it seeds the default image at the next start once the builder image has landed', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'f'.repeat(64)}`,
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
      },
    ],
  });

  const pulls: (readonly string[])[] = [];

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onPull: (run) => {
      pulls.push(run.argv);

      return {};
    },
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  await images.ensureBuilderImage();

  const fetchedBeforeSeed = ctx.ociFetch.readCalls();

  await images.addDefaultImage();

  const seeded = await readImageByName(ctx.db, 'ubuntu');

  expect(seeded?.ref).toBe('mirror.gcr.io/library/ubuntu:24.04');

  expect(pulls).toStrictEqual([
    [
      'docker',
      'pull',
      '--quiet',
      '--platform',
      'linux/amd64',
      'mirror.gcr.io/library/ubuntu:24.04',
    ],
  ]);

  expect(ctx.ociFetch.readCalls()).toStrictEqual(fetchedBeforeSeed);
});

test('it fails a builder image fetch that hangs at its limit, naming IMP_BUILD_IMAGE', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  createStubOciFetch({
    directory: ctx.dataDir,
    images: [{ ref: config.build.image, digest: `sha256:${'f'.repeat(64)}`, fetch: 'hang' }],
  });

  const builder = buildStubImageBuilder({ exported: [], repoDigest: 'sha256:1' });
  const pullLimits: AbortController[] = [];

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
    builderImagePullMs: 300,
    startPullLimit: () => {
      const limit = new AbortController();

      pullLimits.push(limit);

      return limit.signal;
    },
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const image = config.build.image;
  const ensuring = images.ensureBuilderImage();

  await waitFor(() => {
    expect(ctx.ociFetch.readCalls()).toContain(`config ${image}`);
  });

  for (const limit of pullLimits) {
    limit.abort(new DOMException('The operation timed out.', 'TimeoutError'));
  }

  await expect(ensuring).resolves.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: `impd cannot add its builder image ${image} (IMP_BUILD_IMAGE) from its registry, so no image add or build can run: the fetch did not finish in 0.3 s`,
  });
});

test('it exports nothing when the config fetch of the builder image hangs', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  createStubOciFetch({
    directory: ctx.dataDir,
    images: [{ ref: config.build.image, digest: `sha256:${'f'.repeat(64)}`, fetch: 'hang' }],
  });

  const builder = buildStubImageBuilder({ exported: [], repoDigest: 'sha256:1' });
  const pullLimits: AbortController[] = [];

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
    builderImagePullMs: 300,
    startPullLimit: () => {
      const limit = new AbortController();

      pullLimits.push(limit);

      return limit.signal;
    },
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const ensuring = images.ensureBuilderImage();

  await waitFor(() => {
    expect(ctx.ociFetch.readCalls()).toContain(`config ${config.build.image}`);
  });

  for (const limit of pullLimits) {
    limit.abort(new DOMException('The operation timed out.', 'TimeoutError'));
  }

  await expect(ensuring).resolves.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });

  expect(ctx.ociFetch.readCalls()).toStrictEqual([`config ${config.build.image}`]);
});

test('it fetches the builder image again on the add after a fetch that failed', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  createStubOciFetch({
    directory: ctx.dataDir,
    images: [{ ref: config.build.image, digest: `sha256:${'f'.repeat(64)}`, fetch: 'hang' }],
  });

  const builder = buildStubImageBuilder({ exported: [], repoDigest: 'sha256:1' });
  const pullLimits: AbortController[] = [];

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
    builderImagePullMs: 300,
    startPullLimit: () => {
      const limit = new AbortController();

      pullLimits.push(limit);

      return limit.signal;
    },
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const failing = images.ensureBuilderImage();

  await waitFor(() => {
    expect(ctx.ociFetch.readCalls()).toContain(`config ${config.build.image}`);
  });

  for (const limit of pullLimits) {
    limit.abort(new DOMException('The operation timed out.', 'TimeoutError'));
  }

  const first = await failing;

  createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'f'.repeat(64)}`,
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
      },
    ],
  });

  await images.ensureBuilderImage();

  const row = await readImageByName(ctx.db, BUILDER_IMAGE);

  const fetches = ctx.ociFetch.readCalls().filter((call) => call.startsWith('config '));

  expect(first).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  expect(row?.ref).toStrictEqual(config.build.image);
  expect(fetches).toHaveLength(2);
});

test('it stops the wait of a caller that goes, and the fetch it shared goes on for the others', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'f'.repeat(64)}`,
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
      },
    ],
  });

  const builder = buildStubImageBuilder({ exported: [], repoDigest: 'sha256:1' });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const client = new AbortController();

  const leaving = images.ensureBuilderImage(client.signal);
  const staying = images.ensureBuilderImage();

  client.abort(new Error('the client went'));

  await expect(leaving).rejects.toThrowWithMessage(Error, 'the client went');

  await staying;

  const row = await readImageByName(ctx.db, BUILDER_IMAGE);

  const fetches = ctx.ociFetch.readCalls().filter((call) => call.startsWith('config '));

  expect(row?.ref).toStrictEqual(config.build.image);
  expect(fetches).toHaveLength(1);
});

test('it names the error of a step after the fetch that fails past the limit, not the fetch', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'f'.repeat(64)}`,
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
      },
    ],
  });

  const mkfs = createStubImageMkfs(ctx.dataDir);
  const builder = buildStubImageBuilder({ exported: [], repoDigest: 'sha256:1' });
  const pullLimits: AbortController[] = [];

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
    builderImagePullMs: 300,
    startPullLimit: () => {
      const limit = new AbortController();

      pullLimits.push(limit);

      return limit.signal;
    },
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const ensuring = images.ensureBuilderImage();

  await mkfs.waitForStart();

  for (const limit of pullLimits) {
    limit.abort(new DOMException('The operation timed out.', 'TimeoutError'));
  }

  mkfs.fail('no space left on device');

  await expect(ensuring).resolves.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: expect.stringMatching(/^(?!.*the fetch did not finish).*no space left on device/sv),
  });
});

test('it adds the builder image when mkfs.ext4 runs past the fetch limit', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  createStubOciFetch({
    directory: ctx.dataDir,
    images: [
      {
        ref: config.build.image,
        digest: `sha256:${'f'.repeat(64)}`,
        exportTar: createFilesTar(ctx.dataDir, { dockerd: 'builder\n' }),
      },
    ],
  });

  const mkfs = createStubImageMkfs(ctx.dataDir);
  const builder = buildStubImageBuilder({ exported: [], repoDigest: 'sha256:1' });
  const pullLimits: AbortController[] = [];

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
    builderImagePullMs: 300,
    startPullLimit: () => {
      const limit = new AbortController();

      pullLimits.push(limit);

      return limit.signal;
    },
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const ensuring = images.ensureBuilderImage();

  await mkfs.waitForStart();

  for (const limit of pullLimits) {
    limit.abort(new DOMException('The operation timed out.', 'TimeoutError'));
  }

  mkfs.release();

  await expect(ensuring).toResolve();

  const row = await readImageByName(ctx.db, BUILDER_IMAGE);

  expect(row?.ref).toBe(config.build.image);
});

test('it finishes the add, and leaves no hold or builder, when the client leaves while mkfs.ext4 runs', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({
    db: ctx.db,
    dataDir: ctx.dataDir,
    ref: config.build.image,
  });

  const mkfs = createStubImageMkfs(ctx.dataDir);

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const client = new AbortController();

  const adding = images.addImage('busybox:1.37', 'box', { signal: client.signal });

  await mkfs.waitForStart();

  client.abort(new Error('the client went'));
  mkfs.release();

  await adding;

  const box = await readImageByName(ctx.db, 'box');
  const status = await ctx.impd.diskBudget.readStatus();
  const imps = await listImps(ctx.db);

  expect(box?.name).toBe('box');
  expect(status.pendingBytes).toBe(0);
  expect(imps).toStrictEqual([]);
});

test('it leaves no new row and no rootfs when a template takes the name during an add', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({
    db: ctx.db,
    dataDir: ctx.dataDir,
    ref: config.build.image,
  });

  const exporting = Promise.withResolvers<null>();
  const aliased = Promise.withResolvers<null>();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onExport: async () => {
      exporting.resolve(null);

      await aliased.promise;
    },
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const adding = images.addImage('busybox:1.37', 'box');

  await exporting.promise;

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'box', source: 'imp', sourceImpID: 'imp-1' }),
  );

  aliased.resolve(null);

  await expect(adding).resolves.toMatchObject({
    code: 'CONFLICT',
    message: 'image box is a template; make it again from an imp, or pick another name',
  });

  const box = await readImageByName(ctx.db, 'box');
  const status = await ctx.impd.diskBudget.readStatus();

  const stored = readStoredArtifactKeys(ctx.dataDir);

  expect(box?.source).toBe('imp');
  expect(stored).toStrictEqual([]);
  expect(status.pendingBytes).toBe(0);
});

test('it leaves no new row and no rootfs when an alias takes the name during an add', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({
    db: ctx.db,
    dataDir: ctx.dataDir,
    ref: config.build.image,
  });

  const exporting = Promise.withResolvers<null>();
  const aliased = Promise.withResolvers<null>();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
    onExport: async () => {
      exporting.resolve(null);

      await aliased.promise;
    },
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const adding = images.addImage('busybox:1.37', 'box');

  await exporting.promise;
  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await images.updateImageAlias('box', 'base-1');

  aliased.resolve(null);

  await expect(adding).resolves.toMatchObject({ code: 'CONFLICT' });

  const box = await readImageByName(ctx.db, 'box');
  const status = await ctx.impd.diskBudget.readStatus();

  const stored = readStoredArtifactKeys(ctx.dataDir);

  expect(box).toBeUndefined();
  expect(stored).toStrictEqual([]);
  expect(status.pendingBytes).toBe(0);
});

test('#addImage refuses a caller whose guard fails once a builder is ready, and pulls and writes nothing', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const adding = images.addImage('busybox', 'box', {
    guard: () => Promise.resolve(buildCredentialGoneRefusal()),
  });

  await expect(adding).resolves.toMatchObject({ code: 'UNAUTHORIZED' });

  const pulls = builder.guest.runs.filter((run) => run.argv.includes('pull'));

  expect([pulls, await readImageByName(ctx.db, 'box')]).toStrictEqual([[], undefined]);
});

test('#addImage runs its one check after the platform probe and before the pull, and a refusal pulls nothing', async () => {
  const ctx = await setupTest();

  const config = loadConfig({
    IMP_DATA_DIR: ctx.dataDir,
    IMP_BUILD_MEMORY_MIB: '512',
    IMP_BUILD_DISK_GIB: '4',
  });

  await createBuilderImage({ db: ctx.db, dataDir: ctx.dataDir, ref: config.build.image });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.dataDir, { hello: 'pulled\n' })],
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const images = ctx.createImages({
    readRetention: () => () => runArtifactRetention(ctx),
    config,
    runCommand,
    startTar: createTarStarter(Bun.spawn),
    startTimer: startRealTimer,
    countTreeBytes,
    runStreamed,
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.impd.diskBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.withBuilder(request, run),
    }),
  });

  const builders = createImageBuilders({
    openClaims: createClaims().openClaims,
    config,
    db: ctx.db,
    imps: { ...ctx.impd.imps, openBuilderExec: (_name, request) => builder.guest.open(request) },
    images: ctx.impd.images,
    creates: ctx.impd.governed.creates,
    stopping: ctx.impd.stopping,
    ensureImage: (signal) => images.ensureBuilderImage(signal),
  });

  const seen: string[][] = [];

  const adding = images.addImage('busybox', 'box', {
    guard: () => {
      seen.push(builder.guest.runs.map((run) => run.argv.slice(0, 2).join(' ')));

      return Promise.resolve(buildCredentialGoneRefusal());
    },
  });

  await expect(adding).resolves.toMatchObject({ code: 'UNAUTHORIZED' });

  const pulls = builder.guest.runs.filter((run) => run.argv.includes('pull'));

  expect({
    checks: seen.length,
    isProbed: seen.flat().includes('docker version'),
    pulls,
    image: await readImageByName(ctx.db, 'box'),
  }).toStrictEqual({ checks: 1, isProbed: true, pulls: [], image: undefined });
});
