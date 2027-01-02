import { expect, onTestFinished, test } from 'bun:test';
import { existsSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImageOpEvent } from '@impz/api';
import { runCommand } from '@impz/process-bun';
import { buildStubAnswerQueue } from '@impz/shared/test-utils/build-stub-answer-queue';
import {
  STUB_BUILDER_CONTAINER,
  buildStubImageBuilder,
} from '@impz/testing/stand-in/images/build-stub-image-builder';
import { openMigratedCopy } from '@impz/testing/stand-in/platform/open-migrated-copy';
import { toSettledResult } from '@zgeoff/std';
import { updateEnv, waitFor } from '@zgeoff/testing';
import invariant from 'tiny-invariant';
import { loadConfig } from '../config';
import { createDiskBudget } from '../core/files/disk-budget';
import type { DiskBudget } from '../core/files/disk-budget';
import { buildRefused } from '../core/tables/refused';
import { readHostGuestArch } from '../platform/arch/read-host-guest-arch';
import { buildMockNewImp } from '../test-utils/core/build-mock-new-imp';
import { createTestImageBuilds } from '../test-utils/impd/create-test-image-builds';
import { buildQueryGate } from '../test-utils/platform/build-query-gate';
import { captureImpdLogs } from '../test-utils/platform/capture-impd-logs';
import { createImp } from '../test-utils/platform/create-imp';
import { readImageLastUsed } from '../test-utils/platform/read-image-last-used';
import { seedImageLastUsed } from '../test-utils/platform/seed-image-last-used';
import { buildMockNewImage } from '../test-utils/services/build-mock-new-image';
import { buildMockPrincipal } from '../test-utils/services/build-mock-principal';
import { buildMockTokenRecord } from '../test-utils/services/build-mock-token-record';
import { createFilesTar } from '../test-utils/services/create-files-tar';
import { createStubDockerCli } from '../test-utils/services/create-stub-docker-cli';
import { createStubImageMkfs } from '../test-utils/services/create-stub-image-mkfs';
import { removeTokenRecord } from '../test-utils/services/remove-token-record';
import { spawnSparseFilesTar } from '../test-utils/services/spawn-sparse-files-tar';
import { writeTokenRecord } from '../test-utils/services/write-token-record';
import { buildStubStoragePressure } from '../test-utils/vm/build-stub-storage-pressure';
import { createImageArtifactDeps } from '../test-utils/vm/create-image-artifact-deps';
import { readStoredArtifactKeys } from '../test-utils/vm/read-stored-artifact-keys';
import { runArtifactRetention } from '../test-utils/vm/run-artifact-retention';
import { buildImagePaths, buildUploadsDir } from '../vm/storage/build-imp-paths';
import { createXfsBackend } from '../vm/storage/create-xfs-backend';
import { createImage, listImages, readImageByName } from './images/create-image';

async function setupTest() {
  const stack = new AsyncDisposableStack();

  onTestFinished(() => stack.disposeAsync());

  const directory = await mkdtemp(join(tmpdir(), 'image-builds-'));

  stack.defer(() => rm(directory, { recursive: true, force: true }));

  const dataDir = join(directory, 'data');

  await mkdir(dataDir);

  const db = await openMigratedCopy(Date.now);

  stack.defer(() => db.destroy());

  const docker = createStubDockerCli({ directory });

  updateEnv('PATH', docker.path);

  const usage = { usedBytes: 0, availableBytes: 1024 ** 5 };

  const diskBudget = createDiskBudget({
    storage: { readUsage: () => Promise.resolve(usage) },
    reserveBytes: 0,
  });

  const grows: number[] = [];

  const recordedBudget: Pick<DiskBudget, 'withRoom' | 'withGrowingRoom'> = {
    withRoom: diskBudget.withRoom,
    withGrowingRoom: (task) =>
      diskBudget.withGrowingRoom((grow, withRoomCredit) =>
        task(async (totalBytes, writtenBytes) => {
          grows.push(totalBytes);

          await grow(totalBytes, writtenBytes);
        }, withRoomCredit),
      ),
  };

  const storage = createXfsBackend({ run: runCommand, now: Date.now, dataDir });

  return {
    stack,
    directoryPath: directory,
    dataDir,
    db,
    docker,
    storage,
    artifactDeps: createImageArtifactDeps({ db, storage, now: Date.now }),
    usage,
    diskBudget,
    recordedBudget,
    grows,
  };
}

test('it pins, builds and exports in its builder, with no host engine call', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const image = await images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  const saved = await readImageByName(ctx.db, 'web');

  expect(image).toStrictEqual({
    id: expect.toBeString(),
    name: 'web',
    ref: 'imp/web:latest',
    digest: expect.stringMatching(/^imp-build-[a-f0-9]{64}$/v),
    receivedDigest: null,
    source: 'oci',
    sourceImpID: null,
    sizeBytes: expect.toBeNumber(),
    createdAt: expect.toBeValidDate(),
    arch: readHostGuestArch(),
    storageKey: expect.stringMatching(/^img-/u),
    isPinned: false,
  });

  expect(saved).toStrictEqual(image);

  const diskPath = await ctx.storage.openPart(image.storageKey, 'disk');

  expect(existsSync(diskPath)).toBeTrue();

  expect(builder.builtDockerfiles).toStrictEqual([
    `FROM base.test/a@sha256:${'a'.repeat(64)}\nRUN true\n`,
  ]);

  expect(ctx.docker.readCalls()).toStrictEqual([]);

  expect(builder.guest.runs.map((run) => run.argv.slice(1, 3).join(' '))).toStrictEqual([
    'version --format',
    'image inspect',
    'image inspect',
    'build --progress=plain',
    'image inspect',
    'create imp-build:latest',
    `export ${STUB_BUILDER_CONTAINER}`,
  ]);
});

test('it asks for its builder under the name of the image it builds', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  await images.runContextBuild(join(ctx.directoryPath, 'context.tar'), 'chat-web', undefined, {
    signal: new AbortController().signal,
  });

  expect(builder.builderImageNames).toStrictEqual(['chat-web']);
});

test('it logs the pins of a build and the time of each phase on its clock', async () => {
  const ctx = await setupTest();

  const logged = captureImpdLogs();
  const clock = { nowMs: 1000 };

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
    images: {
      'base.test/a:1': {
        Id: `sha256:${'c'.repeat(64)}`,
        RepoDigests: [`base.test/a@sha256:${'a'.repeat(64)}`],
        isOnEngine: false,
      },
    },
    onPull: () => {
      clock.nowMs += 250;

      return {};
    },
    onBuild: () => {
      clock.nowMs += 3000;

      return { stderr: '#1 DONE\n' };
    },
    onExport: () => {
      clock.nowMs += 500;

      return Promise.resolve();
    },
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
    clock: { now: () => clock.nowMs },
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  await images.runContextBuild(join(ctx.directoryPath, 'context.tar'), 'web', undefined, {
    signal: new AbortController().signal,
  });

  expect(logged.filter((line) => /^\w+ impd\.(?:image|artifact) /u.test(line))).toStrictEqual([
    `INFO impd.image image build web: image store classic; pinned FROM base.test/a:1 as base.test/a@sha256:${'a'.repeat(64)}`,
    expect.stringMatching(/^INFO impd\.artifact created image artifact img-/u),
    'INFO impd.image image build web: pins=250ms build=3000ms image=500ms',
  ]);
});

test('it builds in its builder, with no host engine call, under a leftover IMP_BUILD_ISOLATION=host', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir, IMP_BUILD_ISOLATION: 'host' }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const image = await images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  const diskPath = await ctx.storage.openPart(image.storageKey, 'disk');

  expect(existsSync(diskPath)).toBeTrue();

  expect(builder.builtDockerfiles).toStrictEqual([
    `FROM base.test/a@sha256:${'a'.repeat(64)}\nRUN true\n`,
  ]);

  expect(ctx.docker.readCalls()).toStrictEqual([]);
});

test('it lists an on-host build with its builder and step while it runs, and sends its output', async () => {
  const ctx = await setupTest();

  const exporting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const events: ImageOpEvent[] = [];

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
    buildLog: '#4 [2/2] RUN make all\n#4 0.301 cc -o widget main.c\n#4 DONE 0.5s\n',
    onExport: async () => {
      exporting.resolve();

      await release.promise;
    },
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
    clock: { now: () => Date.parse('2026-05-06T07:08:09.000Z') },
  });

  await mkdir(join(ctx.directoryPath, 'context'));

  await Bun.write(
    join(ctx.directoryPath, 'context', 'Dockerfile'),
    'FROM base.test/a:1\nRUN make all\n',
  );

  const building = images.streamImageBuild(join(ctx.directoryPath, 'context'), 'web', {
    onEvent: (event) => {
      events.push(event);
    },
  });

  await exporting.promise;

  const running = await images.listBuildRuns();

  release.resolve();

  await building;

  const left = await images.listBuildRuns();

  expect(running).toStrictEqual([
    {
      name: 'web',
      source: 'host',
      startedAt: new Date('2026-05-06T07:08:09.000Z'),
      phase: 'unpack',
      step: '[2/2] RUN make all',
      builder: 'imp-build-stubstub',
      expiresAt: null,
    },
  ]);

  expect(events.filter((event) => event.type === 'log')).toStrictEqual([
    { type: 'log', text: '#4 [2/2] RUN make all', droppedLines: 0 },
    { type: 'log', text: '#4 0.301 cc -o widget main.c', droppedLines: 0 },
    { type: 'log', text: '#4 DONE 0.5s', droppedLines: 0 },
  ]);

  expect(left).toStrictEqual([]);
});

test('it holds disk in 256 MiB steps as the export grows, not at the image cap', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  await images.runContextBuild(join(ctx.directoryPath, 'context.tar'), 'web', undefined, {
    signal: new AbortController().signal,
  });

  expect(ctx.grows).toStrictEqual([256 * 1024 ** 2]);
});

test('it answers DISK_FULL for an upload and for an export, and keeps nothing', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: spawnSparseFilesTar(ctx.directoryPath, { big: 200 * 1024 ** 2 }).stdout,
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  ctx.usage.availableBytes = 0;

  const uploaded = await toSettledResult(
    images.runContextBuild(join(ctx.directoryPath, 'context.tar'), 'web', undefined, {}),
  );

  const boots = builder.readBoots();

  // room for the upload and for the first step of the export
  ctx.usage.availableBytes = 256 * 1024 ** 2;

  const exported = await toSettledResult(
    images.runContextBuild(join(ctx.directoryPath, 'context.tar'), 'web', undefined, {}),
  );

  const uploads = await readdir(buildUploadsDir(ctx.dataDir));
  const rows = await listImages(ctx.db);
  const status = await ctx.diskBudget.readStatus();

  expect([uploaded, exported]).toMatchObject([
    { status: 'rejected', reason: { code: 'DISK_FULL' } },
    { status: 'rejected', reason: { code: 'DISK_FULL' } },
  ]);

  expect([boots, builder.readBoots(), builder.readLive()]).toStrictEqual([0, 1, 0]);
  expect(uploads).toStrictEqual([]);
  expect(rows).toStrictEqual([]);
  expect(readStoredArtifactKeys(ctx.dataDir)).toStrictEqual([]);
  expect(status.pendingBytes).toBe(0);
});

test('it reads no folder of the host for a caller who may not manage the host', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'a'.repeat(64)}` });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
    principal: buildMockPrincipal({ grants: [{ scope: 'read', on: 'all' }], revokedBy: [] }),
  });

  // a build that read the folder would say that it is missing
  const missing = join(ctx.directoryPath, 'missing');

  const answers = await Promise.all([
    toSettledResult(images.runImageBuild(missing, 'web')),
    toSettledResult(images.streamImageBuild(missing, 'web', {})),
  ]);

  expect(answers).toMatchObject([
    { status: 'rejected', reason: { code: 'FORBIDDEN' } },
    { status: 'rejected', reason: { code: 'FORBIDDEN' } },
  ]);
});

test('it cleans up while an image is written', async () => {
  const ctx = await setupTest();

  const tar = createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' });
  const writing = Promise.withResolvers<void>();
  const rest = Promise.withResolvers<void>();
  const old = buildStubImageBuilder({ exported: [tar], repoDigest: `sha256:${'a'.repeat(64)}` });

  const builder = buildStubImageBuilder({
    exported: new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(tar.subarray(0, 512));
      },
      pull: async (controller) => {
        writing.resolve();

        await rest.promise;

        controller.enqueue(tar.subarray(512));
        controller.close();
      },
    }),
    repoDigest: `sha256:${'b'.repeat(64)}`,
  });

  const builders = buildStubAnswerQueue([old.builders, builder.builders]);

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.next().withBuilder(request, run),
    }),
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const unused = await images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'old',
    undefined,
    {},
  );

  await images.removeImage('old');

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {},
  );

  await writing.promise;
  await runArtifactRetention({ db: ctx.db, storage: ctx.storage });

  const during = readStoredArtifactKeys(ctx.dataDir);

  rest.resolve();

  const image = await building;
  const diskPath = await ctx.storage.openPart(image.storageKey, 'disk');

  expect(during).not.toContain(unused.storageKey);
  expect(existsSync(diskPath)).toBeTrue();
});

test('it stops the export at the step the free disk refuses', async () => {
  const ctx = await setupTest();

  ctx.usage.availableBytes = 300 * 1024 ** 2;

  // tar reaches the second file's header only after the first step is held and some of the export
  // has streamed, so the refusal comes partway through the export
  const builder = buildStubImageBuilder({
    exported: spawnSparseFilesTar(ctx.directoryPath, { small: 1024 ** 2, big: 80 * 1024 ** 2 })
      .stdout,
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  await expect(building).rejects.toMatchObject({ code: 'DISK_FULL' });

  expect(ctx.grows).toStrictEqual([256 * 1024 ** 2, 512 * 1024 ** 2]);
  expect(builder.guest.runs.at(-1)?.closed).toBe(true);
});

test('it releases the disk hold once a build succeeds', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  await images.runContextBuild(join(ctx.directoryPath, 'context.tar'), 'web', undefined, {
    signal: new AbortController().signal,
  });

  const status = await ctx.diskBudget.readStatus();

  expect(ctx.grows).toHaveLength(1);
  expect(status.pendingBytes).toBe(0);
});

test('it removes the least recently used images after a build under storage pressure, and keeps those in use or pinned', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const logged = captureImpdLogs();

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
      readUsage: async () => {
        const named = await listImages(ctx.db);

        return named.length >= 5
          ? { usedBytes: 90, availableBytes: 10 }
          : { usedBytes: 50, availableBytes: 50 };
      },
    },
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  for (const [name, lastUsedAt] of [
    ['web-1111111', '2026-08-01T00:00:00Z'],
    ['web-2222222', '2026-08-02T00:00:00Z'],
    ['web-3333333', '2026-08-03T00:00:00Z'],
    ['web-4444444', '2026-08-04T00:00:00Z'],
    ['web-5555555', '2026-08-05T00:00:00Z'],
  ] as const) {
    const digest = `sha256:${name.slice(-1).repeat(64)}`;

    await createImage(ctx.db, buildMockNewImage({ name, digest, sizeBytes: 1024 ** 3 }));
    await mkdir(buildImagePaths(ctx.dataDir, digest).directory, { recursive: true });
    await writeFile(buildImagePaths(ctx.dataDir, digest).rootfs, '');
    await seedImageLastUsed(ctx, { name, atMs: Date.parse(lastUsedAt) });
  }

  const used = await readImageByName(ctx.db, 'web-1111111');

  invariant(used);

  const imp = await createImp(
    ctx.db,
    buildMockNewImp({ imageName: used.name, imageArtifactId: used.id }),
  );

  await ctx.artifactDeps.findArtifacts().holdArtifact(used.id, { holder: `imp:${imp.id}` });
  await images.updateImagePin('web-2222222', { isPinned: true, subject: 'tester' }, null);

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  await images.runContextBuild(join(ctx.directoryPath, 'context.tar'), 'web-6666666', undefined, {
    signal: new AbortController().signal,
  });

  const kept = await listImages(ctx.db);

  expect(kept.map((image) => image.name)).toStrictEqual([
    'web-1111111',
    'web-2222222',
    'web-5555555',
    'web-6666666',
  ]);

  const removedRootfs = buildImagePaths(ctx.dataDir, `sha256:${'3'.repeat(64)}`).rootfs;
  const usedRootfs = buildImagePaths(ctx.dataDir, `sha256:${'1'.repeat(64)}`).rootfs;

  expect(existsSync(removedRootfs)).toBeFalse();
  expect(existsSync(usedRootfs)).toBeTrue();

  expect(logged.filter((line) => line.includes(' image eviction:'))).toStrictEqual([
    'INFO impd.image image eviction: removed web-3333333 (1.0 GiB, last used 2026-08-03T00:00:00.000Z)',
    'INFO impd.image image eviction: removed web-4444444 (1.0 GiB, last used 2026-08-04T00:00:00.000Z)',
  ]);
});

test('it keeps every image after a build under storage pressure while no marks are set', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: {
      ...ctx.storage,
      ...buildStubStoragePressure({ usedBytes: 99, availableBytes: 1 }),
    },
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-1111111' }));
  await createImage(ctx.db, buildMockNewImage({ name: 'web-2222222' }));
  await seedImageLastUsed(ctx, { atMs: 0 });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  await images.runContextBuild(join(ctx.directoryPath, 'context.tar'), 'web-3333333', undefined, {
    signal: new AbortController().signal,
  });

  const kept = await listImages(ctx.db);

  expect(kept.map((image) => image.name)).toStrictEqual([
    'web-1111111',
    'web-2222222',
    'web-3333333',
  ]);
});

test('it records the service clock as the last use of an image it builds', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...createImageArtifactDeps({
      db: ctx.db,
      storage: ctx.storage,
      now: () => Date.parse('2030-01-01T00:00:00Z'),
    }),
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
    clock: { now: () => Date.parse('2030-01-01T00:00:00Z') },
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  await images.runContextBuild(join(ctx.directoryPath, 'context.tar'), 'web-1111111', undefined, {
    signal: new AbortController().signal,
  });

  const lastUsedAt = await readImageLastUsed(ctx.db, 'web-1111111');

  expect(lastUsedAt).toStrictEqual(new Date('2030-01-01T00:00:00Z'));
});

test('it builds an image from a context directory on the host', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  const contextDir = join(ctx.directoryPath, 'context');

  await mkdir(contextDir);
  await writeFile(join(contextDir, 'Dockerfile'), 'FROM base.test/a:1\nRUN true\n');

  const image = await images.runImageBuild(contextDir, 'web');
  const saved = await readImageByName(ctx.db, 'web');

  expect(saved).toStrictEqual(image);
  expect(image.name).toBe('web');
});

test('it leaves out what .dockerignore drops from a build from a host path, as an upload does', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  const contextDir = join(ctx.directoryPath, 'context');

  await mkdir(join(contextDir, 'logs'), { recursive: true });
  await writeFile(join(contextDir, 'Dockerfile'), 'FROM base.test/a:1\nRUN true\n');
  await writeFile(join(contextDir, '.dockerignore'), 'secret.env\nlogs\n');
  await writeFile(join(contextDir, 'app.js'), '');
  await writeFile(join(contextDir, 'secret.env'), 'TOKEN=teapot\n');
  await writeFile(join(contextDir, 'logs', 'kettle.log'), 'boiled\n');

  await images.runImageBuild(contextDir, 'web', './Dockerfile');

  const listed = builder.builtContexts.map((context) =>
    Bun.spawnSync(['tar', '-t', '-f', '-'], { stdin: context }).stdout.toString(),
  );

  expect(listed).toStrictEqual(['.dockerignore\nDockerfile\napp.js\n']);
});

test('it answers CONFLICT, and keeps no row, when an alias takes the name during a build', async () => {
  const ctx = await setupTest();

  const aliasing = Promise.withResolvers<null>();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
    onExport: async () => {
      await aliasing.promise;
    },
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'base-1' }));

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    { signal: new AbortController().signal },
  );

  await images.updateImageAlias('web', 'base-1');

  aliasing.resolve(null);

  await expect(building).rejects.toMatchObject({ code: 'CONFLICT' });

  const saved = await readImageByName(ctx.db, 'web');

  expect(saved).toBeUndefined();
});

test('it returns a row that still exists when an eviction reaches a same-digest rebuild between its rootfs and its row', async () => {
  const ctx = await setupTest();

  const gate = buildQueryGate('web-1111111');

  ctx.stack.defer(() => {
    gate.release();
  });

  const exportHooks = buildStubAnswerQueue([
    () => {},
    () => {
      gate.arm();
    },
  ]);

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
    onExport: () => {
      exportHooks.next()();

      return Promise.resolve();
    },
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({
      IMP_DATA_DIR: ctx.dataDir,
      IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
      IMP_IMAGE_EVICT_LOW_PERCENT: '60',
    }),
    db: gate.wrap(ctx.db),
    storage: {
      ...ctx.storage,
      ...buildStubStoragePressure({ usedBytes: 90, availableBytes: 10 }),
    },
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  await images.runContextBuild(join(ctx.directoryPath, 'context.tar'), 'web-1111111', undefined, {
    signal: new AbortController().signal,
  });

  await createImage(ctx.db, buildMockNewImage({ name: 'web-2222222' }));
  await seedImageLastUsed(ctx, { name: 'web-1111111', atMs: Date.parse('2026-08-01T00:00:00Z') });

  const rebuilding = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web-1111111',
    undefined,
    { signal: new AbortController().signal },
  );

  await gate.reached;

  await images.runImageEviction();

  gate.release();

  const rebuilt = await rebuilding;
  const rows = await listImages(ctx.db);

  expect(rows.map((row) => row.name)).toStrictEqual(['web-1111111', 'web-2222222']);
  expect(rows[0]?.id).toBe(rebuilt.id);

  const diskPath = await ctx.storage.openPart(rebuilt.storageKey, 'disk');

  expect(existsSync(diskPath)).toBeTrue();
});

test('it rebuilds an image under a new digest when an eviction reaches the build before its row', async () => {
  const ctx = await setupTest();

  const gate = buildQueryGate('web-1111111');

  ctx.stack.defer(() => {
    gate.release();
  });

  const first = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the first build\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const second = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the second build\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
    onExport: () => {
      gate.arm();

      return Promise.resolve();
    },
  });

  const builders = buildStubAnswerQueue([first.builders, second.builders]);

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({
      IMP_DATA_DIR: ctx.dataDir,
      IMP_IMAGE_EVICT_HIGH_PERCENT: '80',
      IMP_IMAGE_EVICT_LOW_PERCENT: '60',
    }),
    db: gate.wrap(ctx.db),
    storage: {
      ...ctx.storage,
      ...buildStubStoragePressure({ usedBytes: 90, availableBytes: 10 }),
    },
    diskBudget: ctx.recordedBudget,
    createBuilders: () => ({
      withBuilder: (request, run) => builders.next().withBuilder(request, run),
    }),
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const old = await images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web-1111111',
    undefined,
    { signal: new AbortController().signal },
  );

  await createImage(ctx.db, buildMockNewImage({ name: 'web-2222222' }));
  await seedImageLastUsed(ctx, { name: 'web-1111111', atMs: Date.parse('2026-08-01T00:00:00Z') });

  const rebuilding = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web-1111111',
    undefined,
    { signal: new AbortController().signal },
  );

  await gate.reached;

  await images.runImageEviction();

  gate.release();

  const rebuilt = await rebuilding;
  const rows = await listImages(ctx.db);

  expect(rebuilt.digest).not.toBe(old.digest);

  expect(rows.map((row) => [row.name, row.digest])).toStrictEqual([
    ['web-1111111', rebuilt.digest],
    ['web-2222222', expect.toBeString()],
  ]);
});

test('it releases the disk hold when the export is over the file limit', async () => {
  const ctx = await setupTest();

  const many = Object.fromEntries(
    Array.from({ length: 20 }, (_, index) => [`f${String(index)}`, 'x']),
  );

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, many)],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir, IMP_BUILD_IMAGE_MAX_FILES: '5' }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  await expect(building).rejects.toThrowWithMessage(
    Error,
    "the built image's filesystem is over 5 files (IMP_BUILD_IMAGE_MAX_FILES)",
  );

  const status = await ctx.diskBudget.readStatus();

  expect(ctx.grows).toHaveLength(1);
  expect(status.pendingBytes).toBe(0);
});

test('it refuses an export over IMP_BUILD_IMAGE_MAX_FILES', async () => {
  const ctx = await setupTest();

  const many = Object.fromEntries(
    Array.from({ length: 20 }, (_, index) => [`f${String(index)}`, 'x']),
  );

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, many)],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir, IMP_BUILD_IMAGE_MAX_FILES: '5' }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  await expect(building).rejects.toThrowWithMessage(
    Error,
    "the built image's filesystem is over 5 files (IMP_BUILD_IMAGE_MAX_FILES)",
  );
});

test('it releases the disk hold when the free disk refuses the export', async () => {
  const ctx = await setupTest();

  ctx.usage.availableBytes = 256 * 1024 ** 2;

  const builder = buildStubImageBuilder({
    exported: spawnSparseFilesTar(ctx.directoryPath, { big: 200 * 1024 ** 2 }).stdout,
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  await expect(building).rejects.toMatchObject({ code: 'DISK_FULL' });

  const status = await ctx.diskBudget.readStatus();

  expect(ctx.grows).toHaveLength(1);
  expect(status.pendingBytes).toBe(0);
});

test('it releases the disk hold when the client goes while the builder holds its export open', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
    isExportStalled: true,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const client = new AbortController();

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: client.signal,
    },
  );

  await waitFor(() => {
    expect(ctx.grows).not.toBeEmpty();
  });

  client.abort(new Error('the client went'));

  await expect(building).rejects.toThrowWithMessage(Error, 'the client went');

  const status = await ctx.diskBudget.readStatus();

  expect(status.pendingBytes).toBe(0);
});

test('it fails the build when the client goes while the builder holds its export open', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
    isExportStalled: true,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const client = new AbortController();

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: client.signal,
    },
  );

  await waitFor(() => {
    expect(ctx.grows).not.toBeEmpty();
  });

  client.abort(new Error('the client went'));

  await expect(building).rejects.toThrowWithMessage(Error, 'the client went');
});

test('it leaves no new row and no rootfs when a template takes the name during the build', async () => {
  const ctx = await setupTest();

  const exporting = Promise.withResolvers<null>();
  const templated = Promise.withResolvers<null>();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
    onExport: async () => {
      exporting.resolve(null);

      await templated.promise;
    },
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  await exporting.promise;

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'web', source: 'imp', sourceImpID: 'imp-1' }),
  );

  templated.resolve(null);

  await expect(building).rejects.toThrowWithMessage(
    Error,
    'image web is a template; make it again from an imp, or pick another name',
  );

  const rows = await listImages(ctx.db);
  const status = await ctx.diskBudget.readStatus();

  expect(rows.map((row) => [row.name, row.source])).toStrictEqual([['web', 'imp']]);
  expect(status.pendingBytes).toBe(0);
});

test('it refuses a build whose name a template took during the build', async () => {
  const ctx = await setupTest();

  const exporting = Promise.withResolvers<null>();
  const templated = Promise.withResolvers<null>();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
    onExport: async () => {
      exporting.resolve(null);

      await templated.promise;
    },
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  await exporting.promise;

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'web', source: 'imp', sourceImpID: 'imp-1' }),
  );

  templated.resolve(null);

  await expect(building).rejects.toThrowWithMessage(
    Error,
    'image web is a template; make it again from an imp, or pick another name',
  );
});

test('it keeps the rootfs another build of the digest is writing when its own row fails', async () => {
  const ctx = await setupTest();

  const mkfs = createStubImageMkfs(ctx.directoryPath);

  updateEnv('PATH', `${mkfs.bin}:${process.env['PATH'] ?? ''}`);

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'web.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  await Bun.write(
    join(ctx.directoryPath, 'web2.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const failing = images.runContextBuild(join(ctx.directoryPath, 'web.tar'), 'web', undefined, {
    signal: new AbortController().signal,
  });

  const kept = images.runContextBuild(join(ctx.directoryPath, 'web2.tar'), 'web2', undefined, {
    signal: new AbortController().signal,
  });

  await mkfs.waitForStart();

  await waitFor(() => {
    expect(builder.guest.runs.filter((run) => run.argv[1] === 'export' && run.closed)).toHaveLength(
      2,
    );
  });

  await createImage(
    ctx.db,
    buildMockNewImage({ name: 'web', source: 'imp', sourceImpID: 'imp-1' }),
  );

  mkfs.release();

  await expect(failing).rejects.toThrowWithMessage(
    Error,
    'image web is a template; make it again from an imp, or pick another name',
  );

  const image = await kept;
  const diskPath = await ctx.storage.openPart(image.storageKey, 'disk');

  expect(existsSync(diskPath)).toBeTrue();
});

test('it keeps the rootfs when an image rm runs while a build of its digest is between rootfs and row', async () => {
  const ctx = await setupTest();

  const gate = buildQueryGate('web2');

  ctx.stack.defer(() => {
    gate.release();
  });

  const exportHooks = buildStubAnswerQueue([
    () => {},
    () => {
      gate.arm();
    },
  ]);

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
    onExport: () => {
      exportHooks.next()();

      return Promise.resolve();
    },
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: gate.wrap(ctx.db),
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'web.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  await Bun.write(
    join(ctx.directoryPath, 'web2.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const first = await images.runContextBuild(join(ctx.directoryPath, 'web.tar'), 'web', undefined, {
    signal: new AbortController().signal,
  });

  const second = images.runContextBuild(join(ctx.directoryPath, 'web2.tar'), 'web2', undefined, {
    signal: new AbortController().signal,
  });

  await gate.reached;

  await images.removeImage('web');

  gate.release();

  await second;

  const rows = await listImages(ctx.db);

  expect(rows.map((row) => [row.name, row.digest])).toStrictEqual([['web2', first.digest]]);

  const diskPath = await ctx.storage.openPart(first.storageKey, 'disk');

  expect(existsSync(diskPath)).toBeTrue();
});

test('it leaves a template that takes the name during a build as it is, and retention removes the artifact of a removed image', async () => {
  const ctx = await setupTest();

  const gate = buildQueryGate('web2');

  ctx.stack.defer(() => {
    gate.release();
  });

  const exportHooks = buildStubAnswerQueue([
    () => {},
    () => {
      gate.arm();
    },
  ]);

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
    onExport: () => {
      exportHooks.next()();

      return Promise.resolve();
    },
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: gate.wrap(ctx.db),
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'web.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  await Bun.write(
    join(ctx.directoryPath, 'web2.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const first = await images.runContextBuild(join(ctx.directoryPath, 'web.tar'), 'web', undefined, {
    signal: new AbortController().signal,
  });

  const second = images.runContextBuild(join(ctx.directoryPath, 'web2.tar'), 'web2', undefined, {
    signal: new AbortController().signal,
  });

  await gate.reached;

  await images.removeImage('web');

  const template = buildMockNewImage({ name: 'web2', source: 'imp', sourceImpID: 'imp-1' });

  await createImage(ctx.db, template);

  gate.release();

  await expect(second).rejects.toMatchObject({ code: 'CONFLICT' });

  await runArtifactRetention(ctx);

  const rows = await listImages(ctx.db);

  expect(rows.map((row) => [row.name, row.digest])).toStrictEqual([['web2', template.digest]]);

  const diskPath = await ctx.storage.openPart(first.storageKey, 'disk');

  expect(existsSync(diskPath)).toBeFalse();
});

test('it removes the files of an artifact whose rename fails after they are written', async () => {
  const ctx = await setupTest();

  const failing = createImageArtifactDeps({
    db: ctx.db,
    storage: {
      ...ctx.storage,
      renameArtifact: () => Promise.reject(new Error('the mount failed')),
    },
    now: Date.now,
  });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...failing,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,

    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  await expect(building).rejects.toThrow(/the mount failed/u);

  const rows = await listImages(ctx.db);

  expect(rows).toStrictEqual([]);
  expect(readdirSync(join(ctx.dataDir, 'artifacts'))).toStrictEqual([]);
});

test('it returns the error of an artifact rename that fails after the files are written', async () => {
  const ctx = await setupTest();

  const failing = createImageArtifactDeps({
    db: ctx.db,
    storage: {
      ...ctx.storage,
      renameArtifact: () => Promise.reject(new Error('the mount failed')),
    },
    now: Date.now,
  });

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...failing,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,

    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  await expect(building).rejects.toThrow(/the mount failed/u);
});

test('it leaves no hold or staged files when the client goes while mkfs.ext4 runs', async () => {
  const ctx = await setupTest();

  const mkfs = createStubImageMkfs(ctx.directoryPath);

  updateEnv('PATH', `${mkfs.bin}:${process.env['PATH'] ?? ''}`);

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const client = new AbortController();

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: client.signal,
    },
  );

  await mkfs.waitForStart();

  client.abort(new Error('the client went'));
  mkfs.release();

  await building;

  const status = await ctx.diskBudget.readStatus();

  expect(
    readdirSync(join(ctx.dataDir, 'artifacts')).filter((entry) => entry.startsWith('new-')),
  ).toStrictEqual([]);

  expect(status.pendingBytes).toBe(0);
});

test('it ends a build as done when the client goes after its image got the name', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const client = new AbortController();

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

      // the eviction after a build reads this, once the image has its name
      readUsage: async () => {
        const named = await listImages(ctx.db);

        if (named.length > 0) {
          client.abort(new Error('the client went'));
        }

        return { usedBytes: 50, availableBytes: 50 };
      },
    },
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const built = await images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    { signal: client.signal },
  );

  expect(client.signal.aborted).toBeTrue();
  expect(built.name).toBe('web');
});

test('it stages the tar of an image outside the stage of its artifact, and removes it when the build ends', async () => {
  const ctx = await setupTest();

  const mkfs = createStubImageMkfs(ctx.directoryPath);

  updateEnv('PATH', `${mkfs.bin}:${process.env['PATH'] ?? ''}`);

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  await mkfs.waitForStart();

  const artifactsDir = join(ctx.dataDir, 'artifacts');

  const staged = readdirSync(artifactsDir).map((name) => ({
    folder: name.replace(/^(?<prefix>new-).*$/v, '$<prefix>'),
    files: readdirSync(join(artifactsDir, name)).toSorted(),
  }));

  const tarsDuring = readdirSync(join(ctx.dataDir, 'image-tars'));

  mkfs.release();

  await building;

  expect(staged).toStrictEqual([{ folder: 'new-', files: ['root.tar', 'rootfs.ext4'] }]);
  expect(tarsDuring).toHaveLength(1);
  expect(readdirSync(join(ctx.dataDir, 'image-tars'))).toStrictEqual([]);
});

test('it ends a stalled export over a limit at once, with its builder and its disk hold', async () => {
  const ctx = await setupTest();

  const many = Object.fromEntries(
    Array.from({ length: 20 }, (_, index) => [`f${String(index)}`, 'x']),
  );

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, many)],
    repoDigest: `sha256:${'a'.repeat(64)}`,
    isExportStalled: true,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir, IMP_BUILD_IMAGE_MAX_FILES: '5' }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  await expect(building).rejects.toThrowWithMessage(
    Error,
    "the built image's filesystem is over 5 files (IMP_BUILD_IMAGE_MAX_FILES)",
  );

  const status = await ctx.diskBudget.readStatus();

  expect(builder.readLive()).toBe(0);
  expect(builder.guest.runs.at(-1)?.closed).toBe(true);
  expect(status.pendingBytes).toBe(0);
});

test('it refuses a Dockerfile the input guard refuses', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'a'.repeat(64)}` });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, {
      Dockerfile: 'FROM base.test/a:1\nADD https://example.com/x /x\n',
    }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  await expect(building).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});

test('it boots no builder for a Dockerfile the input guard refuses', async () => {
  const ctx = await setupTest();

  const builder = buildStubImageBuilder({ exported: [], repoDigest: `sha256:${'a'.repeat(64)}` });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, {
      Dockerfile: 'FROM base.test/a:1\nADD https://example.com/x /x\n',
    }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  await expect(building).rejects.toMatchObject({ code: 'BAD_REQUEST' });

  expect(builder.readBoots()).toBe(0);
  expect(builder.guest.runs).toStrictEqual([]);
});

test("it changes no host file through a built image's image.json link", async () => {
  const ctx = await setupTest();

  const hostFile = join(ctx.directoryPath, 'host-file');
  const tree = join(ctx.directoryPath, 'linked-tree');

  await writeFile(hostFile, "the host's\n");
  await mkdir(join(tree, 'etc', 'imp'), { recursive: true });

  symlinkSync(hostFile, join(tree, 'etc', 'imp', 'image.json'));

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', tree, '-c', '.']).stdout],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  await images.runContextBuild(join(ctx.directoryPath, 'context.tar'), 'web', undefined, {
    signal: new AbortController().signal,
  });

  expect(readFileSync(hostFile, 'utf8')).toBe("the host's\n");
});

test('it refuses an image whose /etc/imp is a link to a host directory', async () => {
  const ctx = await setupTest();

  const hostDir = join(ctx.directoryPath, 'host-dir');
  const tree = join(ctx.directoryPath, 'linked-tree');

  await mkdir(hostDir);
  await mkdir(join(tree, 'etc'), { recursive: true });

  symlinkSync(hostDir, join(tree, 'etc', 'imp'));

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', tree, '-c', '.']).stdout],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  await expect(building).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringContaining("the image's /etc/imp is a symlink"),
  });
});

test('it writes nothing into the host directory an /etc/imp link names', async () => {
  const ctx = await setupTest();

  const hostDir = join(ctx.directoryPath, 'host-dir');
  const tree = join(ctx.directoryPath, 'linked-tree');

  await mkdir(hostDir);
  await mkdir(join(tree, 'etc'), { recursive: true });

  symlinkSync(hostDir, join(tree, 'etc', 'imp'));

  const builder = buildStubImageBuilder({
    exported: [Bun.spawnSync(['tar', '-C', tree, '-c', '.']).stdout],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => builder.builders,
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  await expect(building).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    message: expect.stringContaining("the image's /etc/imp is a symlink"),
  });

  expect(existsSync(join(hostDir, 'image.json'))).toBeFalse();
});

test('it reports a build whose helper has no image left as a failed build', async () => {
  const ctx = await setupTest();

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => ({
      withBuilder: () =>
        Promise.resolve(
          buildRefused('NOT_FOUND', 'image imp-builder not found', {
            kind: 'image',
            name: 'imp-builder',
          }),
        ),
    }),
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {},
  );

  await expect(building).rejects.toMatchObject({
    code: 'BUILD_FAILED',
    message: 'image imp-builder not found',
  });
});

test('it refuses a caller whose token went while the helper booted, and builds and writes nothing', async () => {
  const ctx = await setupTest();

  const token = buildMockTokenRecord();

  const builder = buildStubImageBuilder({
    exported: [createFilesTar(ctx.directoryPath, { hello: 'from the builder\n' })],
    repoDigest: `sha256:${'a'.repeat(64)}`,
  });

  await writeTokenRecord(ctx.db, token, []);

  const images = createTestImageBuilds({
    ...ctx.artifactDeps,
    config: loadConfig({ IMP_DATA_DIR: ctx.dataDir }),
    db: ctx.db,
    storage: ctx.storage,
    diskBudget: ctx.recordedBudget,
    createBuilders: () => ({
      withBuilder: async (request, run) => {
        await removeTokenRecord(ctx.db, token.id);

        return builder.builders.withBuilder(request, run);
      },
    }),
    principal: buildMockPrincipal({ credentialId: token.id }),
  });

  await Bun.write(
    join(ctx.directoryPath, 'context.tar'),
    createFilesTar(ctx.directoryPath, { Dockerfile: 'FROM base.test/a:1\nRUN true\n' }),
  );

  const building = images.runContextBuild(
    join(ctx.directoryPath, 'context.tar'),
    'web',
    undefined,
    {
      signal: new AbortController().signal,
    },
  );

  await expect(building).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

  const builds = builder.guest.runs.filter((run) => run.argv.includes('build'));

  expect([builds, await readImageByName(ctx.db, 'web')]).toStrictEqual([[], undefined]);
});
